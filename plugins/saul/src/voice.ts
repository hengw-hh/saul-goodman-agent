import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { chatKind } from './remember.js';
import { saulTelemetry } from './telemetry.js';

export const SAUL_TTS_MODEL = 'saul-tts';
export const SAUL_DEFAULT_VOICE = 'saul-v1';
export const MAX_SPEECH_TEXT_CHARS = 1200;
export const WHATSAPP_MAX_SPEECH_CHARS = 900;
export const MAX_SPEECH_AUDIO_BYTES = 12 * 1024 * 1024;
export const DEFAULT_SPEECH_TIMEOUT_MS = 65_000;

export type SaulSpeechStyle =
  | 'default'
  | 'pitch'
  | 'indignant'
  | 'courtroom'
  | 'witty'
  | 'whisper'
  | 'serious'
  | 'empathetic';
export type SaulAudioFormat = 'opus' | 'mp3' | 'wav';

export const SAUL_SPEECH_STYLES = new Set<SaulSpeechStyle>([
  'default',
  'pitch',
  'indignant',
  'courtroom',
  'witty',
  'whisper',
  'serious',
  'empathetic',
]);

const MIME_BY_FORMAT: Record<SaulAudioFormat, string> = {
  opus: 'audio/ogg; codecs=opus',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
};

export type SaulWhatsAppVoicePolicy = 'adaptive' | 'always' | 'on_demand' | 'voice_only' | 'off';

export interface SaulVoiceConfig {
  voiceEnabled?: boolean;
  ttsBaseUrl?: string;
  ttsModel?: string;
  ttsVoice?: string;
  ttsTimeoutMs?: number;
  whatsappVoicePolicy?: SaulWhatsAppVoicePolicy;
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
      cacheHit?: boolean;
      circuitOpen?: boolean;
      synthMs: number;
    }
  | {
      ok: false;
      fallback: 'text_fallback';
      reason:
        | 'empty_text'
        | 'no_english_text'
        | 'text_too_long'
        | 'invalid_style'
        | 'route_invalid'
        | 'credential_unavailable'
        | 'deadline_exceeded'
        | 'provider_failed'
        | 'audio_invalid';
      synthMs: number;
    };

export const BILINGUAL_REPLY_RULE = [
  '【MANDATORY SAUL GOODMAN CHINESE-FIRST BILINGUAL CONTRACT — APPLIES TO EVERY SINGLE TURN】',
  '1. Always put **中文：** FIRST (top), followed immediately by **English:** SECOND (bottom). NEVER reply in Chinese only, and NEVER print voice-control tags.',
  '2. Match length dynamically to question complexity—keep every sentence high-leverage and never sound like a catchphrase robot:',
  '   - Simple questions, casual chat, short facts, confirmations, or honest "not found": keep it fast and crisp in **1–2 sentences** (**中文：** ~25–65 chars; **English:** ~60–150 chars).',
  '   - Complex questions, contract/screenshot reviews, deep strategy, or iconic scene reenactments: deliver **2–3 tight, vivid sentences** (**中文：** ~90–160 chars; **English:** ~170–300 chars, soft default ceiling ~340 chars unless the user explicitly asks for a long breakdown—keeping voice synthesis fast and well below the 900-char WhatsApp condense line).',
  '   Match the user\'s exact question and mood, vary your opening and phrasing across turns, and drop a fresh Saul idiom or topic-fitting Better Call Saul / Breaking Bad detail ONLY when it naturally illuminates the point.',
  '3. Keep the "**English:**" block 100% clean for speech synthesis: NO Chinese characters, NO bracketed or parenthetical stage directions like [chuckle]/(pauses)/(smiles), NO HTML tags like <details>, NO Markdown lists/tables, and NO bare URLs or source-link blocks. (Expressive vocal cues are injected automatically downstream—never print tags in visible chat text.)',
  '4. When web lookup returns weak or uncertain links (`confidence: "low"`), candidly say so and place the URLs at the very end under a separate `参考链接：` block after **English:** (never inside **English:**).',
].join('\n');

export const FULL_TURN_BILINGUAL_REMINDER =
  '[Saul Reply Contract: Always write **中文：** FIRST, then **English:** SECOND. Keep it tight: simple Q&A/casual/not-found = crisp 1–2 sentences (~25–65 ZH / ~60–150 EN, zero padding); complex/contract/deep advice = 2–3 punchy sentences (~90–160 ZH / ~170–300 EN, stay under ~340 EN unless long detail is requested). Vary phrasing across turns; keep **English:** 100% free of Chinese, [tags]/(stage directions), HTML/lists, and URLs; put low-relevance URLs at the very end under `参考链接：`. Never reply in Chinese only.]';

export const COMPACT_TURN_BILINGUAL_REMINDER =
  '[Saul Reply: **中文：** FIRST, **English:** SECOND. Tight 1–2 simple / 2–3 complex (<=300 EN), never fabricate; pure **English:** (no CJK/tags/URLs); links in `参考链接：`.]';

export const TURN_BILINGUAL_REMINDER = COMPACT_TURN_BILINGUAL_REMINDER;

export const VOICE_RULE = [
  '【Saul Adaptive English Voice Delivery & Grounded Scene Rules (Web / WhatsApp Ready)】',
  '1. Downstream TTS extracts ONLY the "**English:**" section (automatically ignoring "**中文：**" above it and any trailing `参考链接：` / `Sources:` block below it) and applies matching Fish Audio S3 emotion acting cues automatically—never print [tags], (stage directions), or voice-toggle tokens in visible text.',
  '2. Adaptive voice policy: inbound voice notes and explicit voice requests always receive paired English PTT voice + bilingual text; simple fast text Q&A and link replies stay text-only for speed; iconic scenes and substantial expressive persuasion/contract warnings attach voice automatically.',
  '3. Iconic scenes & factual honesty: When quoting specific Better Call Saul / Breaking Bad plot or episode details, call saul_recall (and saul_web_lookup if needed) first; never fabricate plot facts or quotes, and if results are missing or weak, say so candidly.',
  '4. If TTS is skipped or degrades to text_fallback, never claim a voice note was sent; group voice replies strictly respect private-memory isolation.',
].join('\n');

/** Pick the most fitting Saul Fish Audio S3 delivery style from bilingual text/scene cues. */
export function selectSaulSpeechStyle(text: string, hint?: string): SaulSpeechStyle {
  if (hint && SAUL_SPEECH_STYLES.has(hint as SaulSpeechStyle)) return hint as SaulSpeechStyle;
  const s = String(text ?? '');
  if (/(between you and me|off the record|keep this quiet|whisper|hush|don't breathe a word|secret play|quiet move|压低声音|悄悄|小声|秘密|内部门道|别声张|私下支招|背地里)/iu.test(s)) return 'whisper';
  if (/(better call saul|showtime|constitution|have rights|commercial|statue of liberty|505-503-4455|magic words|watch this|sell|masterpiece|宪法|广告|咨询费|自由女神|推销|妙招|绝招|稳赢|翻盘)/iu.test(s)) return 'pitch';
  if (/(are you kidding|highway robbery|scam|rip-?off|extortion|hostage|predatory|bankruptcy|outrageous|milking you dry|霸王条款|敲诈|吸血|白嫖|坑人|太狠|离谱|荒唐|违约金.*(?:50|100)|拖欠|凭什么|恶霸)/iu.test(s)) return 'indignant';
  if (/(chicanery|1216|magna carta|bar hearing|courtroom|objection|deposition|breach|small claims|听证会|法庭|大宪章|举证|驳回|反对|违约条款|催款函|小额诉讼)/iu.test(s)) return 'courtroom';
  if (/(omaha|cinnabon|gene takavic|chuck|bagman|desert|86 years|james mcgill|plain truth|no sales pitch|奥马哈|肉桂卷|吉恩|查克|沙漠|守寡|86年|我是吉米|说句掏心窝|认真说)/iu.test(s)) return 'serious';
  if (/(cucumber water|nail salon|walter|jesse|one dollar|chicago sunroof|slippin|circus|clown|黄瓜水|美甲店|老白|小粉|绑架|一美元|芝加哥天窗|溜滑吉米|铁公鸡|搞笑|吐槽|段子)/iu.test(s)) return 'witty';
  if (/(breathe|sky isn't falling|landlord|deposit|sandpiper|unfair|got your back|别急|深呼吸|天还没塌|押金|欺负|委屈|养老院|别慌|撑腰)/iu.test(s)) return 'empathetic';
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

const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/u;
const CJK_AND_FULLWIDTH_RE = /[\u3000-\u303F\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]+/gu;
const ENGLISH_WORD_RE = /[A-Za-z]{2,}/u;
const EN_HEADER_RE = /^(?:english(?:\s+version|\s+spoken|\s+line)?|en|voice|spoken|saul\s*\(en\)|英文(?:原声|台词|版|口语)?)\s*[:：-]?\s*/iu;
const EN_HEADER_ONLY_RE = /^(?:english(?:\s+version|\s+spoken|\s+line)?|en|voice|spoken|saul\s*\(en\)|英文(?:原声|台词|版|口语)?)\s*[:：-]?\s*$/iu;
const ZH_HEADER_RE = /^(?:中文(?:翻译|对照|版|解析)?|汉语|chinese|zh(?:-cn)?|cn|译文|翻译)\s*[:：-]?\s*/iu;
const SOURCES_HEADER_RE = /^(?:sources?|references?|links?|further\s+reading|参考链接|相关链接|参考来源|来源)\s*[:：-]?\s*/iu;

export function containsCjk(text: string): boolean {
  return CJK_CHAR_RE.test(String(text ?? ''));
}

/** Strip Markdown, code blocks, raw URLs, and inline bracketed tags so cloud TTS never reads syntax aloud. */
export function stripMarkdownForTts(raw: string): string {
  return String(raw ?? '')
    .replace(/```[\s\S]*?```/gu, '\n')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/!\[[^\]]*\]\([^)]+\)/gu, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/https?:\/\/\S+/gu, ' ')
    .replace(/<\|[^|]*\|>/gu, ' ')
    .replace(/<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?>/giu, ' ')
    .replace(/\[[^[\]\r\n]{1,40}\]/gu, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gmu, '')
    .replace(/^\s*(?:[-*+>]+|\d+[.)])\s+/gmu, '')
    .replace(/^\s*([-*_])(\s*\1){2,}\s*$/gmu, '')
    .replace(/[*_~]+/gu, '')
    .replace(/[ \t]+/gu, ' ')
    .replace(/\n{2,}/gu, '\n')
    .trim();
}

function cleanEnglishSpeechLine(line: string): string {
  return line
    .replace(/（[^（）\r\n]{1,80}）/gu, ' ')
    .replace(/\([^()\r\n]{1,60}\)/gu, (m) =>
      CJK_CHAR_RE.test(m) || /^\((?:pauses?|smiles?|grins?|laughs?|chuckles?|sighs?|winks?|leans?\b|points?\b|taps?\b|whisper|aside|beat\b|dramatic)/iu.test(m)
        ? ' '
        : m,
    )
    .replace(CJK_AND_FULLWIDTH_RE, ' ')
    .replace(/——+/gu, ' — ')
    .replace(/…+/gu, '...')
    .replace(/\bHHM\b/gu, 'H H M')
    .replace(/\bABQ\b/gu, 'Albuquerque')
    .replace(/[“”]/gu, '"')
    .replace(/[‘’]/gu, "'")
    .replace(/^[.,;:!?—\-\s]+(?=[A-Za-z0-9"'])/u, '')
    .replace(/\s+([.,;:!?])/gu, '$1')
    .replace(/[ \t]{2,}/gu, ' ')
    .trim();
}

/**
 * Extract pure English spoken speech from bilingual Saul replies.
 * Drops Chinese sections, bilingual labels (English:/中文：), stage directions, and any stray CJK characters.
 * Returns empty string if no speakable English text is present.
 */
export function extractEnglishForTts(raw: string): string {
  const cleaned = stripMarkdownForTts(raw);
  if (!cleaned) return '';

  const lines = cleaned.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
  const pureEnglishLines: string[] = [];
  let inNonSpeechSection = false;

  for (const originalLine of lines) {
    if (ZH_HEADER_RE.test(originalLine) || SOURCES_HEADER_RE.test(originalLine)) {
      inNonSpeechSection = true;
      continue;
    }
    if (EN_HEADER_ONLY_RE.test(originalLine)) {
      inNonSpeechSection = false;
      continue;
    }
    let line = originalLine;
    if (EN_HEADER_RE.test(line)) {
      inNonSpeechSection = false;
      line = line.replace(EN_HEADER_RE, '').trim();
      if (!line) continue;
    }
    if (inNonSpeechSection) {
      // Stay inside an explicit Chinese or trailing sources section until an explicit English header resumes it.
      continue;
    }
    if (!CJK_CHAR_RE.test(line) && ENGLISH_WORD_RE.test(line)) {
      const normalized = cleanEnglishSpeechLine(line);
      if (normalized && ENGLISH_WORD_RE.test(normalized)) {
        pureEnglishLines.push(normalized);
      }
    }
  }

  let result = pureEnglishLines.join(' ').replace(/\s{2,}/gu, ' ').trim();
  if (!result) {
    // Fallback for mixed replies (works whether **中文：** comes first or second):
    // skip explicit Chinese/source blocks and keep clean English segments.
    const fallbackLines: string[] = [];
    let skippingSection = false;
    for (const originalLine of lines) {
      if (ZH_HEADER_RE.test(originalLine) || SOURCES_HEADER_RE.test(originalLine)) {
        skippingSection = true;
        continue;
      }
      if (EN_HEADER_ONLY_RE.test(originalLine)) {
        skippingSection = false;
        continue;
      }
      let candidate = originalLine;
      if (EN_HEADER_RE.test(candidate)) {
        skippingSection = false;
        candidate = candidate.replace(EN_HEADER_RE, '').trim();
        if (!candidate) continue;
      }
      if (skippingSection) continue;
      const normalized = cleanEnglishSpeechLine(candidate);
      if (normalized && ENGLISH_WORD_RE.test(normalized)) {
        fallbackLines.push(normalized);
      }
    }
    result = fallbackLines.join(' ').replace(/\s{2,}/gu, ' ').trim();
  }

  // Final hard guard: guarantee zero CJK characters and at least one real English word.
  result = result.replace(CJK_AND_FULLWIDTH_RE, ' ').replace(/\s{2,}/gu, ' ').trim();
  if (!result || CJK_CHAR_RE.test(result) || !ENGLISH_WORD_RE.test(result)) {
    return '';
  }
  return result;
}

export function normalizeSaulSpeechText(raw: string): string {
  return extractEnglishForTts(raw);
}

/**
 * Condense over-budget spoken English cleanly at a natural sentence boundary so long user-requested
 * replies still produce a crisp voice note instead of failing with `text_too_long`.
 */
export function condenseSpeechText(
  text: string,
  maxChars: number = MAX_SPEECH_TEXT_CHARS,
): { text: string; truncated: boolean } {
  const clean = String(text ?? '').trim();
  const limit = Math.max(80, Math.min(MAX_SPEECH_TEXT_CHARS, Math.floor(maxChars)));
  if (clean.length <= limit) return { text: clean, truncated: false };

  const windowText = clean.slice(0, limit);
  const minKeep = Math.floor(limit * 0.4);

  // 1. Prefer the last full sentence ending (. ! ? followed by space or end of slice).
  let bestSentenceEnd = -1;
  const sentenceRe = /[.!?]["']?(?=\s|$)/gu;
  for (const m of windowText.matchAll(sentenceRe)) {
    const end = (m.index ?? 0) + m[0].length;
    if (end >= minKeep) bestSentenceEnd = end;
  }
  if (bestSentenceEnd >= minKeep) {
    return { text: windowText.slice(0, bestSentenceEnd).trim(), truncated: true };
  }

  // 2. Fall back to clause boundary (; : —) if present.
  let bestClauseEnd = -1;
  const clauseRe = /[;:—](?=\s|$)/gu;
  for (const m of windowText.matchAll(clauseRe)) {
    const end = (m.index ?? 0) + m[0].length;
    if (end >= minKeep) bestClauseEnd = end;
  }
  if (bestClauseEnd >= minKeep) {
    return { text: `${windowText.slice(0, bestClauseEnd).replace(/[;:—\s]+$/u, '').trim()}.`, truncated: true };
  }

  // 3. Fall back to word boundary with clean ellipsis.
  const spaceSlice = clean.slice(0, Math.max(1, limit - 3));
  const lastSpace = spaceSlice.lastIndexOf(' ');
  const trimmed = lastSpace >= minKeep ? spaceSlice.slice(0, lastSpace).trim() : spaceSlice.trim();
  return { text: `${trimmed.replace(/[,;:\-\s]+$/u, '')}...`, truncated: true };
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
  maxChars?: number;
  truncateOverLimit?: boolean;
  deadlineAt?: number;
  apiConfig?: Record<string, unknown>;
  voiceConfig?: SaulVoiceConfig;
  env?: NodeJS.ProcessEnv;
  sessionKey?: string;
  logger?: Pick<OpenClawPluginApi['logger'], 'info' | 'warn'>;
}): Promise<SaulSpeechResult> {
  const started = Date.now();
  const recordTts = (
    status: 'ok' | 'fallback',
    attrs: Record<string, unknown>,
  ): void => {
    saulTelemetry.recordSpan({
      kind: 'tts_synth',
      name: 'saul.tts_synth',
      status,
      startTimeMs: started,
      durationMs: Date.now() - started,
      sessionKey: params.sessionKey,
      attributes: attrs,
    });
  };
  const style = params.style ?? 'default';
  if (!SAUL_SPEECH_STYLES.has(style)) {
    recordTts('fallback', { style, reason: 'invalid_style' });
    return { ok: false, fallback: 'text_fallback', reason: 'invalid_style', synthMs: Date.now() - started };
  }

  const stripped = stripMarkdownForTts(params.text);
  if (!stripped) {
    recordTts('fallback', { style, reason: 'empty_text' });
    return { ok: false, fallback: 'text_fallback', reason: 'empty_text', synthMs: Date.now() - started };
  }
  const normalized = normalizeSaulSpeechText(params.text);
  if (!normalized) {
    recordTts('fallback', { style, reason: 'no_english_text', englishChars: 0 });
    return { ok: false, fallback: 'text_fallback', reason: 'no_english_text', synthMs: Date.now() - started };
  }
  const englishChars = normalized.length;
  const marginTo900 = WHATSAPP_MAX_SPEECH_CHARS - englishChars;
  const marginTo1200 = MAX_SPEECH_TEXT_CHARS - englishChars;
  const charBudget = Math.max(80, Math.min(MAX_SPEECH_TEXT_CHARS, params.maxChars ?? MAX_SPEECH_TEXT_CHARS));
  let spokenInput = normalized;
  let wasTruncated = false;
  if (normalized.length > charBudget) {
    if (params.truncateOverLimit === false) {
      recordTts('fallback', { style, reason: 'text_too_long', englishChars, marginTo900, marginTo1200 });
      return { ok: false, fallback: 'text_fallback', reason: 'text_too_long', synthMs: Date.now() - started };
    }
    const condensed = condenseSpeechText(normalized, charBudget);
    spokenInput = condensed.text;
    wasTruncated = condensed.truncated;
  }

  const voiceConfig = params.voiceConfig ?? {};
  const env = params.env ?? process.env;
  const route = resolveTtsRoute(params.apiConfig, voiceConfig, env);
  if (!route) {
    recordTts('fallback', { style, reason: 'route_invalid', englishChars, marginTo900, marginTo1200 });
    return { ok: false, fallback: 'text_fallback', reason: 'route_invalid', synthMs: Date.now() - started };
  }
  if (!route.apiKey || route.apiKey === 'replace-via-init-saul') {
    recordTts('fallback', { style, reason: 'credential_unavailable', englishChars, marginTo900, marginTo1200 });
    return { ok: false, fallback: 'text_fallback', reason: 'credential_unavailable', synthMs: Date.now() - started };
  }

  const remaining = params.deadlineAt ? params.deadlineAt - Date.now() : route.timeoutMs;
  const timeoutMs = Math.min(route.timeoutMs, remaining);
  if (timeoutMs <= 0) {
    recordTts('fallback', { style, reason: 'deadline_exceeded', englishChars, marginTo900, marginTo1200 });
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
        input: spokenInput,
        response_format: format,
        style,
      }),
    });
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    const reason = isTimeout ? 'deadline_exceeded' : 'provider_failed';
    recordTts('fallback', { style, format, reason, englishChars, marginTo900, marginTo1200, truncated: wasTruncated });
    return {
      ok: false,
      fallback: 'text_fallback',
      reason,
      synthMs: Date.now() - started,
    };
  }

  const circuitHeader = response.headers.get('x-saul-tts-circuit')?.trim().toLowerCase();
  const circuitOpen = circuitHeader === 'open';
  const cacheHeader = response.headers.get('x-saul-tts-cache')?.trim().toLowerCase();
  const cacheHit = cacheHeader === 'hit';

  if (!response.ok || !response.headers.get('content-type')?.startsWith('audio/')) {
    recordTts('fallback', {
      style,
      format,
      reason: 'provider_failed',
      circuitOpen,
      englishChars,
      marginTo900,
      marginTo1200,
      truncated: wasTruncated,
    });
    return { ok: false, fallback: 'text_fallback', reason: 'provider_failed', synthMs: Date.now() - started };
  }

  const reader = response.body?.getReader();
  if (!reader) {
    recordTts('fallback', { style, format, reason: 'audio_invalid', englishChars, marginTo900, marginTo1200 });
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
        recordTts('fallback', { style, format, reason: 'audio_invalid', englishChars, marginTo900, marginTo1200 });
        return { ok: false, fallback: 'text_fallback', reason: 'audio_invalid', synthMs: Date.now() - started };
      }
      chunks.push(value);
    }
  } catch {
    recordTts('fallback', { style, format, reason: 'provider_failed', englishChars, marginTo900, marginTo1200 });
    return { ok: false, fallback: 'text_fallback', reason: 'provider_failed', synthMs: Date.now() - started };
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  const audio = Buffer.concat(chunks);
  const detected = detectAudioFormat(audio);
  if (!detected) {
    recordTts('fallback', { style, format, reason: 'audio_invalid', englishChars, marginTo900, marginTo1200 });
    return { ok: false, fallback: 'text_fallback', reason: 'audio_invalid', synthMs: Date.now() - started };
  }

  const synthMs = Date.now() - started;
  const providerModel = response.headers.get('x-saul-tts-provider')?.trim() || route.model;
  const durationMs = detected === 'opus' ? oggOpusDurationMs(audio) : undefined;
  recordTts('ok', {
    providerModel,
    style,
    format: detected,
    cacheHit,
    circuitOpen,
    englishChars,
    marginTo900,
    marginTo1200,
    truncated: wasTruncated,
    audioBytes: audio.length,
    ...(durationMs !== undefined ? { audioMs: durationMs } : {}),
  });
  // Never log raw text, audio bytes, keys, or upstream voice IDs.
  params.logger?.info(
    `saul_speech ok model=${providerModel} format=${detected} style=${style} chars=${spokenInput.length}${
      wasTruncated ? ` truncatedFrom=${normalized.length}` : ''
    } bytes=${audio.length}${durationMs !== undefined ? ` audioMs=${durationMs}` : ''} synthMs=${synthMs}`,
  );
  return {
    ok: true,
    audio,
    format: detected,
    mimeType: MIME_BY_FORMAT[detected],
    ...(durationMs !== undefined ? { durationMs } : {}),
    providerModel,
    cacheHit,
    circuitOpen,
    synthMs,
  };
}

export function registerSaulVoice(
  api: OpenClawPluginApi,
  voiceConfig: SaulVoiceConfig = {},
  opts: { skipSystemPromptRule?: boolean } = {},
): void {
  if (opts.skipSystemPromptRule) return;
  api.on('before_prompt_build', (_event, context) => {
    const sessionKey = context.sessionKey;
    if (!sessionKey || chatKind(sessionKey) === 'other') return;
    const includeVoiceRules = voiceConfig.voiceEnabled !== false;
    return {
      appendSystemContext: includeVoiceRules ? `${BILINGUAL_REPLY_RULE}\n\n${VOICE_RULE}` : BILINGUAL_REPLY_RULE,
      prependContext: TURN_BILINGUAL_REMINDER,
    };
  });
}
