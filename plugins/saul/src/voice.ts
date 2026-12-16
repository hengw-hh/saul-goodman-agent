import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { chatKind } from './remember.js';

export const SAUL_TTS_MODEL = 'saul-tts';
export const SAUL_DEFAULT_VOICE = 'saul-v1';
export const MAX_SPEECH_TEXT_CHARS = 1200;
export const MAX_SPEECH_AUDIO_BYTES = 12 * 1024 * 1024;
export const DEFAULT_SPEECH_TIMEOUT_MS = 65_000;

export type SaulSpeechStyle = 'default' | 'pitch' | 'courtroom' | 'witty' | 'serious' | 'empathetic';
export type SaulAudioFormat = 'opus' | 'mp3' | 'wav';

export const SAUL_SPEECH_STYLES = new Set<SaulSpeechStyle>([
  'default',
  'pitch',
  'courtroom',
  'witty',
  'serious',
  'empathetic',
]);

const MIME_BY_FORMAT: Record<SaulAudioFormat, string> = {
  opus: 'audio/ogg; codecs=opus',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
};

export interface SaulVoiceConfig {
  voiceEnabled?: boolean;
  ttsBaseUrl?: string;
  ttsModel?: string;
  ttsVoice?: string;
  ttsTimeoutMs?: number;
  apiKey?: string;
  fetchImpl?: typeof globalThis.fetch;
}

export type SaulSpeechResult =
  | {
      ok: true;
      audio: Buffer;
      format: SaulAudioFormat;
      mimeType: string;
      durationMs?: number;
      providerModel: string;
      synthMs: number;
    }
  | {
      ok: false;
      fallback: 'text_fallback';
      reason:
        | 'empty_text'
        | 'text_too_long'
        | 'invalid_style'
        | 'route_invalid'
        | 'credential_unavailable'
        | 'deadline_exceeded'
        | 'provider_failed'
        | 'audio_invalid';
      synthMs: number;
    };

export const VOICE_RULE = [
  '【索尔语音表达与名场面演绎规则（WhatsApp / 语音通道就绪）】',
  '当对话通过语音通道或语音播报交付时，用索尔·古德曼口语化的节奏表达：短句利落、善用自然停顿、带美甲店后屋律所的街头机灵劲儿，绝不输出裸 Markdown 符号、代码块或长链接让语音引擎硬读。',
  '当用户想听《风骚律师》/《绝命毒师》经典名场面或名台词（如电视广告、听证会 1216、沙漠扛七百万、美甲店黄瓜水、肉桂卷店吉恩、法庭最终自白）时，先调用 saul_recall 核准剧情细节，再贴合场景情绪（推销张力/法庭锋芒/自嘲调侃/沉稳克制）自然演绎，绝不编造不存在的剧情。',
  '如果语音合成降级为纯文本（text_fallback），严禁声称“已发语音给你”；群聊语音中同样严守私聊记忆隔离，绝不提及私聊内容。',
].join('\n');

/** Pick the most fitting Saul Fish Audio delivery style from text/scene cues. */
export function selectSaulSpeechStyle(text: string, hint?: string): SaulSpeechStyle {
  if (hint && SAUL_SPEECH_STYLES.has(hint as SaulSpeechStyle)) return hint as SaulSpeechStyle;
  const s = String(text ?? '');
  if (/(better call saul|showtime|宪法|广告|咨询费|505-503-4455|自由女神)/iu.test(s)) return 'pitch';
  if (/(听证会|法庭|chicanery|1216|大宪章|举证|驳回|反对|违约条款|催款函)/iu.test(s)) return 'courtroom';
  if (/(奥马哈|cinnabon|肉桂卷|吉恩|查克|沙漠|守寡|86年|james mcgill|我是吉米)/iu.test(s)) return 'serious';
  if (/(黄瓜水|美甲店|老白|小粉|绑架|一美元|芝加哥天窗|溜滑吉米)/iu.test(s)) return 'witty';
  if (/(别急|深呼吸|天还没塌|押金|欺负|委屈|养老院|sandpiper)/iu.test(s)) return 'empathetic';
  return 'default';
}

/** Parse exact Ogg Opus playback duration in ms from the last OggS page granule position (48 kHz). */
export function oggOpusDurationMs(audio: Buffer): number | undefined {
  const idx = audio.lastIndexOf('OggS');
  if (idx < 0 || idx + 14 > audio.length) return undefined;
  const granule = audio.readBigInt64LE(idx + 6);
  if (granule <= 0n) return undefined;
  return Math.round(Number(granule) / 48);
}

export function detectAudioFormat(audio: Buffer): SaulAudioFormat | null {
  if (!Buffer.isBuffer(audio) || audio.length < 32) return null;
  if (audio.subarray(0, 4).toString('ascii') === 'OggS') return 'opus';
  if (
    audio.subarray(0, 4).toString('ascii') === 'RIFF' &&
    audio.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'wav';
  }
  if (
    audio.subarray(0, 3).toString('ascii') === 'ID3' ||
    (audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0)
  ) {
    return 'mp3';
  }
  return null;
}

/** Strip Markdown, code blocks, raw URLs, and inline bracketed tags so cloud TTS never reads syntax aloud. */
export function stripMarkdownForTts(raw: string): string {
  return String(raw ?? '')
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/!\[[^\]]*\]\([^)]+\)/gu, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/https?:\/\/\S+/gu, ' ')
    .replace(/<\|[^|]*\|>/gu, ' ')
    .replace(/\[[^[\]\r\n]{1,40}\]/gu, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gmu, '')
    .replace(/^\s*[-*+>]\s+/gmu, '')
    .replace(/[*_~]+/gu, '')
    .replace(/[\r\n]+/gu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .trim();
}

export function normalizeSaulSpeechText(raw: string): string {
  return stripMarkdownForTts(raw)
    .replace(/——+/gu, '，')
    .replace(/\.{3,}|…+/gu, '，')
    .replace(/\bHHM\b/gu, 'H H M')
    .replace(/\bABQ\b/gu, 'Albuquerque')
    .replace(/，{2,}/gu, '，')
    .trim();
}

function resolveTtsRoute(
  apiConfig: Record<string, unknown> | undefined,
  overrides: SaulVoiceConfig,
  env: NodeJS.ProcessEnv,
): { baseUrl: string; apiKey: string | undefined; model: string; voice: string; timeoutMs: number } | null {
  const openaiCfg = (
    (apiConfig?.tts as Record<string, unknown> | undefined)?.providers as Record<string, unknown> | undefined
  )?.openai as Record<string, unknown> | undefined;

  const baseUrl =
    overrides.ttsBaseUrl ??
    (typeof openaiCfg?.baseUrl === 'string' ? openaiCfg.baseUrl : undefined) ??
    env.SAUL_TTS_BASE_URL;
  if (!baseUrl || !/^https?:\/\//u.test(baseUrl)) return null;

  let apiKey = overrides.apiKey;
  if (!apiKey) {
    const cred = openaiCfg?.apiKey;
    if (typeof cred === 'string' && cred.trim()) {
      apiKey = cred.trim();
    } else if (cred && typeof cred === 'object' && (cred as Record<string, unknown>).source === 'env') {
      const id = String((cred as Record<string, unknown>).id ?? '');
      apiKey = id ? env[id] : undefined;
    } else {
      apiKey = env.SAUL_9ROUTER_API_KEY;
    }
  }

  const model =
    overrides.ttsModel ??
    (typeof openaiCfg?.model === 'string' ? openaiCfg.model : undefined) ??
    SAUL_TTS_MODEL;
  const voice =
    overrides.ttsVoice ??
    (typeof openaiCfg?.voice === 'string' ? openaiCfg.voice : undefined) ??
    SAUL_DEFAULT_VOICE;
  const timeoutMs = overrides.ttsTimeoutMs ?? DEFAULT_SPEECH_TIMEOUT_MS;
  return { baseUrl: baseUrl.replace(/\/+$/u, ''), apiKey, model, voice, timeoutMs };
}

/**
 * Deterministic Saul speech synthesis against 9Router's OpenAI-compatible `/audio/speech` route.
 * Always degrades gracefully with `{ ok: false, fallback: 'text_fallback' }` so chat text never fails.
 */
export async function synthesizeSaulSpeech(params: {
  text: string;
  style?: SaulSpeechStyle;
  format?: SaulAudioFormat;
  deadlineAt?: number;
  apiConfig?: Record<string, unknown>;
  voiceConfig?: SaulVoiceConfig;
  env?: NodeJS.ProcessEnv;
  logger?: Pick<OpenClawPluginApi['logger'], 'info' | 'warn'>;
}): Promise<SaulSpeechResult> {
  const started = Date.now();
  const style = params.style ?? 'default';
  if (!SAUL_SPEECH_STYLES.has(style)) {
    return { ok: false, fallback: 'text_fallback', reason: 'invalid_style', synthMs: Date.now() - started };
  }

  const normalized = normalizeSaulSpeechText(params.text);
  if (!normalized) {
    return { ok: false, fallback: 'text_fallback', reason: 'empty_text', synthMs: Date.now() - started };
  }
  if (normalized.length > MAX_SPEECH_TEXT_CHARS) {
    return { ok: false, fallback: 'text_fallback', reason: 'text_too_long', synthMs: Date.now() - started };
  }

  const voiceConfig = params.voiceConfig ?? {};
  const env = params.env ?? process.env;
  const route = resolveTtsRoute(params.apiConfig, voiceConfig, env);
  if (!route) {
    return { ok: false, fallback: 'text_fallback', reason: 'route_invalid', synthMs: Date.now() - started };
  }
  if (!route.apiKey || route.apiKey === 'replace-via-init-saul') {
    return { ok: false, fallback: 'text_fallback', reason: 'credential_unavailable', synthMs: Date.now() - started };
  }

  const remaining = params.deadlineAt ? params.deadlineAt - Date.now() : route.timeoutMs;
  const timeoutMs = Math.min(route.timeoutMs, remaining);
  if (timeoutMs <= 0) {
    return { ok: false, fallback: 'text_fallback', reason: 'deadline_exceeded', synthMs: Date.now() - started };
  }

  const format: SaulAudioFormat = params.format ?? 'opus';
  const fetchImpl = voiceConfig.fetchImpl ?? globalThis.fetch;

  let response: Response;
  try {
    response = await fetchImpl(`${route.baseUrl}/audio/speech`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${route.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: route.model,
        voice: route.voice,
        input: normalized,
        response_format: format,
        style,
      }),
    });
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      ok: false,
      fallback: 'text_fallback',
      reason: isTimeout ? 'deadline_exceeded' : 'provider_failed',
      synthMs: Date.now() - started,
    };
  }

  if (!response.ok || !response.headers.get('content-type')?.startsWith('audio/')) {
    return { ok: false, fallback: 'text_fallback', reason: 'provider_failed', synthMs: Date.now() - started };
  }

  const reader = response.body?.getReader();
  if (!reader) {
    return { ok: false, fallback: 'text_fallback', reason: 'audio_invalid', synthMs: Date.now() - started };
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_SPEECH_AUDIO_BYTES) {
        return { ok: false, fallback: 'text_fallback', reason: 'audio_invalid', synthMs: Date.now() - started };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, fallback: 'text_fallback', reason: 'provider_failed', synthMs: Date.now() - started };
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  const audio = Buffer.concat(chunks);
  const detected = detectAudioFormat(audio);
  if (!detected) {
    return { ok: false, fallback: 'text_fallback', reason: 'audio_invalid', synthMs: Date.now() - started };
  }

  const synthMs = Date.now() - started;
  const providerModel = response.headers.get('x-saul-tts-provider')?.trim() || route.model;
  const durationMs = detected === 'opus' ? oggOpusDurationMs(audio) : undefined;
  // Never log raw text, audio bytes, keys, or upstream voice IDs.
  params.logger?.info(
    `saul_speech ok model=${providerModel} format=${detected} style=${style} bytes=${audio.length}${
      durationMs !== undefined ? ` audioMs=${durationMs}` : ''
    } synthMs=${synthMs}`,
  );
  return {
    ok: true,
    audio,
    format: detected,
    mimeType: MIME_BY_FORMAT[detected],
    ...(durationMs !== undefined ? { durationMs } : {}),
    providerModel,
    synthMs,
  };
}

export function registerSaulVoice(api: OpenClawPluginApi, voiceConfig: SaulVoiceConfig = {}): void {
  api.on('before_prompt_build', (_event, context) => {
    if (!voiceConfig.voiceEnabled) return;
    const sessionKey = context.sessionKey;
    if (!sessionKey || chatKind(sessionKey) === 'other') return;
    return { appendSystemContext: VOICE_RULE };
  });
}
