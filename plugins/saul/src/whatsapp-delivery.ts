import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { opusWaveform } from './delivery-waveform.js';
import { chatKind } from './remember.js';
import { saulTelemetry } from './telemetry.js';
import {
  extractEnglishForTts,
  MAX_SPEECH_TEXT_CHARS,
  selectSaulSpeechStyle,
  synthesizeSaulSpeech,
  WHATSAPP_MAX_SPEECH_CHARS,
  type SaulSpeechResult,
  type SaulVoiceConfig,
  type SaulWhatsAppVoicePolicy,
} from './voice.js';

export const DELIVERY_BOUNDARY_GLOBAL = '__saulDeliveryBoundaryV1';

export type WhatsAppVoicePolicy = SaulWhatsAppVoicePolicy;

const VALID_VOICE_POLICIES = new Set<WhatsAppVoicePolicy>(['always', 'on_demand', 'voice_only', 'off']);

export function resolveWhatsAppVoicePolicy(raw?: string): WhatsAppVoicePolicy {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (VALID_VOICE_POLICIES.has(normalized as WhatsAppVoicePolicy)) {
    return normalized as WhatsAppVoicePolicy;
  }
  return 'always';
}

export interface WhatsAppDeliveryReceipt {
  messageId?: string;
}

export interface WhatsAppDeliveryPort {
  sessionKey: string;
  accountId: string;
  conversationId: string;
  messageId: string;
  inboundVoice: boolean;
  inboundText?: string;
  sendText(text: string): Promise<WhatsAppDeliveryReceipt>;
  sendVoice(audio: { audio: Buffer; mimeType: string; waveform?: Uint8Array }): Promise<WhatsAppDeliveryReceipt>;
  start(): void;
  stop(): void;
}

export interface SaulWhatsAppDeliveryDeps {
  synthesizeFn?: typeof synthesizeSaulSpeech;
  waveformFn?: typeof opusWaveform;
  voicePolicy?: WhatsAppVoicePolicy;
  maxSpeechChars?: number;
  apiConfig?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
}

const EXPLICIT_VOICE_REQUEST_RE =
  /(语音|发语音|用语音|回语音|朗读|念出来|读出来|说出来|听听|听一下|声演|演绎|复刻|名场面|voice\s*note|send\s*(?:me\s*)?(?:a\s*)?voice|speak|read\s*(?:it\s*)?aloud|say\s*it|audio|better call saul|chicanery|lightning bolts)/iu;

const PROMPT_CACHE_MAX = 512;
const PROMPT_CACHE_TTL_MS = 15 * 60_000;
const SETTLED_MAX = 1024;
const SETTLED_TTL_MS = 30 * 60_000;

/**
 * WhatsApp outbound voice policy:
 * - Default ('always'): ALWAYS attach Saul's pure-English Opus PTT voice note first, followed by full bilingual text,
 *   for both direct messages and @-mentioned group replies.
 * - 'on_demand': attach voice on inbound voice notes or explicit voice/iconic-scene requests.
 * - 'voice_only': attach voice only when the inbound turn itself was a voice note.
 * - 'off': never attach voice notes (text only).
 */
export function shouldAttachWhatsAppVoice(params: {
  inboundVoice: boolean;
  userPrompt?: string;
  replyText?: string;
  policy?: WhatsAppVoicePolicy;
}): boolean {
  const policy = resolveWhatsAppVoicePolicy(params.policy);
  if (policy === 'off') return false;
  if (policy === 'always') return true;
  if (params.inboundVoice) return true;
  if (policy === 'voice_only') return false;
  const prompt = String(params.userPrompt ?? '').trim();
  if (!prompt) return false;
  return EXPLICIT_VOICE_REQUEST_RE.test(prompt);
}

function readTextPayload(payload: unknown): string {
  if (typeof payload === 'string') return payload.trim();
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    if (typeof rec.text === 'string') return rec.text.trim();
    if (typeof rec.body === 'string') return rec.body.trim();
  }
  return '';
}

function pruneMap<T extends { at: number }>(map: Map<string, T>, max: number, ttlMs: number, now: number): void {
  for (const [k, v] of map) {
    if (now - v.at > ttlMs) map.delete(k);
  }
  while (map.size > max) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

export interface SaulWhatsAppDeliveryBoundary {
  version: 1;
  createWhatsAppPlan(port: WhatsAppDeliveryPort): {
    dispatcherOptions: {
      onReplyStart: () => void;
      onSettled: () => { visibleReplySent: boolean };
    };
    delivery: {
      observeMessageSent: true;
      durable: () => false;
      preparePayload: (payload: unknown, info: { kind: string }) => Promise<Record<string, unknown> | null>;
      deliver: (payload: unknown, info: { kind: string }) => Promise<{ visibleReplySent: boolean }>;
      onError: () => void;
    };
    replyOptions: {
      disableBlockStreaming: true;
    };
    finalize: (result?: { observedReplyDelivery?: boolean }) => boolean;
  };
}

export function createSaulWhatsAppDeliveryBoundary(
  api: Pick<OpenClawPluginApi, 'logger'> & { config?: Record<string, unknown> },
  voiceConfig: SaulVoiceConfig = {},
  deps: SaulWhatsAppDeliveryDeps = {},
): SaulWhatsAppDeliveryBoundary {
  const synthesizeFn = deps.synthesizeFn ?? synthesizeSaulSpeech;
  const waveformFn = deps.waveformFn ?? opusWaveform;
  const latestPromptBySession = new Map<string, { text: string; at: number }>();
  const settledTurns = new Map<string, { at: number }>();

  const recordPrompt = (sessionKey: string, text: string) => {
    const clean = text.trim();
    if (!sessionKey || !clean) return;
    const now = Date.now();
    pruneMap(latestPromptBySession, PROMPT_CACHE_MAX, PROMPT_CACHE_TTL_MS, now);
    latestPromptBySession.set(sessionKey, { text: clean.slice(0, 600), at: now });
  };

  const boundary: SaulWhatsAppDeliveryBoundary & { _recordPrompt: typeof recordPrompt } = {
    version: 1,
    _recordPrompt: recordPrompt,
    createWhatsAppPlan(port: WhatsAppDeliveryPort) {
      let visible = false;
      const deliveryKey = `${port.sessionKey}:${port.messageId}`;
      const promptHint = port.inboundText?.trim() || latestPromptBySession.get(port.sessionKey)?.text || '';

      const deliverFinalText = async (rawReply: string): Promise<{ visibleReplySent: boolean }> => {
        const deliveryStarted = Date.now();
        const replyText = rawReply.trim();
        if (!replyText) return { visibleReplySent: visible };

        const now = Date.now();
        pruneMap(settledTurns, SETTLED_MAX, SETTLED_TTL_MS, now);
        if (settledTurns.has(deliveryKey)) {
          api.logger.info(`saul_whatsapp duplicate_ignored key=${port.messageId}`);
          return { visibleReplySent: true };
        }
        settledTurns.set(deliveryKey, { at: now });

        const effectiveEnv = deps.env ?? process.env;
        const effectivePolicy = resolveWhatsAppVoicePolicy(
          deps.voicePolicy ?? voiceConfig.whatsappVoicePolicy ?? effectiveEnv.SAUL_WHATSAPP_VOICE_POLICY,
        );
        const wantVoice =
          voiceConfig.voiceEnabled !== false &&
          shouldAttachWhatsAppVoice({
            inboundVoice: port.inboundVoice,
            userPrompt: promptHint,
            replyText,
            policy: effectivePolicy,
          });
        const englishOnly = extractEnglishForTts(replyText);
        const englishChars = englishOnly.length;
        const marginTo900 = WHATSAPP_MAX_SPEECH_CHARS - englishChars;
        const marginTo1200 = MAX_SPEECH_TEXT_CHARS - englishChars;

        const synthesizeVoicePayload = async (): Promise<{
          ok: true;
          audio: Buffer;
          mimeType: string;
          waveform?: Uint8Array;
        } | { ok: false; reason: string }> => {
          if (!englishOnly) {
            api.logger.info(`saul_whatsapp voice_fallback reason=no_english_text`);
            return { ok: false, reason: 'no_english_text' };
          }
          const style = selectSaulSpeechStyle(replyText);
          let speechRes: SaulSpeechResult;
          try {
            speechRes = await synthesizeFn({
              text: replyText,
              style,
              format: 'opus',
              maxChars: deps.maxSpeechChars ?? WHATSAPP_MAX_SPEECH_CHARS,
              truncateOverLimit: true,
              apiConfig: deps.apiConfig ?? api.config,
              voiceConfig,
              env: deps.env,
              sessionKey: port.sessionKey,
              logger: api.logger,
            });
          } catch {
            speechRes = { ok: false, fallback: 'text_fallback', reason: 'provider_failed', synthMs: 0 };
          }
          if (!speechRes.ok) {
            api.logger.info(`saul_whatsapp voice_fallback reason=${speechRes.reason}`);
            return { ok: false, reason: speechRes.reason };
          }
          const waveform = await waveformFn(speechRes.audio).catch(() => undefined);
          return {
            ok: true,
            audio: speechRes.audio,
            mimeType: speechRes.mimeType,
            ...(waveform ? { waveform } : {}),
          };
        };

        const voiceState: { outcome: 'sent' | 'skipped' | 'text_fallback'; fallbackReason?: string } = {
          outcome: 'skipped',
        };
        const sendVoicePayload = async (prepared: Awaited<ReturnType<typeof synthesizeVoicePayload>>) => {
          if (!prepared.ok) {
            voiceState.outcome = 'text_fallback';
            voiceState.fallbackReason = prepared.reason;
            return;
          }
          try {
            await port.sendVoice({
              audio: prepared.audio,
              mimeType: prepared.mimeType,
              ...(prepared.waveform ? { waveform: prepared.waveform } : {}),
            });
            visible = true;
            voiceState.outcome = 'sent';
          } catch {
            voiceState.outcome = 'text_fallback';
            voiceState.fallbackReason = 'send_voice_failed';
            api.logger.warn('saul_whatsapp send_voice_failed fallback=text_fallback');
          }
        };

        // Always complete TTS + waveform before sending so English PTT voice and full bilingual
        // text land back-to-back in one synchronized step (never split by intervening messages).
        if (wantVoice) {
          await sendVoicePayload(await synthesizeVoicePayload());
        }

        const sendPairedText = async () => {
          try {
            await port.sendText(replyText);
          } catch (firstErr) {
            // If voice already went out, retry once after a short pause so a transient socket hiccup
            // does not leave an orphaned voice-only message without its paired bilingual text.
            if (voiceState.outcome !== 'sent') throw firstErr;
            await new Promise((r) => setTimeout(r, 300));
            await port.sendText(replyText);
          }
        };

        try {
          await sendPairedText();
          visible = true;
        } catch (err) {
          if (!visible) settledTurns.delete(deliveryKey);
          saulTelemetry.recordSpan({
            kind: 'whatsapp_delivery',
            name: 'saul.whatsapp_delivery',
            status: 'error',
            startTimeMs: deliveryStarted,
            durationMs: Date.now() - deliveryStarted,
            sessionKey: port.sessionKey,
            attributes: {
              chatKind: chatKind(port.sessionKey),
              policy: effectivePolicy,
              inboundVoice: port.inboundVoice,
              attachedVoice: voiceState.outcome === 'sent',
              voiceOutcome: voiceState.outcome,
              englishChars,
              marginTo900,
              marginTo1200,
              ...(voiceState.fallbackReason ? { fallbackReason: voiceState.fallbackReason } : {}),
            },
          });
          throw err;
        }

        saulTelemetry.recordSpan({
          kind: 'whatsapp_delivery',
          name: 'saul.whatsapp_delivery',
          status: voiceState.outcome === 'text_fallback' ? 'fallback' : 'ok',
          startTimeMs: deliveryStarted,
          durationMs: Date.now() - deliveryStarted,
          sessionKey: port.sessionKey,
          attributes: {
            chatKind: chatKind(port.sessionKey),
            policy: effectivePolicy,
            inboundVoice: port.inboundVoice,
            attachedVoice: voiceState.outcome === 'sent',
            voiceOutcome: voiceState.outcome,
            englishChars,
            marginTo900,
            marginTo1200,
            ...(voiceState.fallbackReason ? { fallbackReason: voiceState.fallbackReason } : {}),
          },
        });
        api.logger.info(
          `saul_whatsapp delivered policy=${effectivePolicy} inboundVoice=${port.inboundVoice} voice=${voiceState.outcome} textSent=true`,
        );
        return { visibleReplySent: visible };
      };

      const preparePayload = async (payload: unknown, info: { kind: string }) => {
        if (info.kind !== 'final') return null;
        const text = readTextPayload(payload);
        if (!text) return null;
        return { text, channelData: { saulDelivery: { version: 1, deliveryKey, text } } };
      };

      return {
        dispatcherOptions: {
          onReplyStart: () => port.start(),
          onSettled: () => {
            port.stop();
            return { visibleReplySent: visible };
          },
        },
        delivery: {
          observeMessageSent: true,
          durable: () => false,
          preparePayload,
          deliver: async (payload: unknown, info: { kind: string }) => {
            if (info.kind !== 'final') return { visibleReplySent: false };
            const text = readTextPayload(payload);
            if (!text) return { visibleReplySent: visible };
            return await deliverFinalText(text);
          },
          onError: () => api.logger.warn('saul_whatsapp delivery boundary failed closed'),
        },
        replyOptions: {
          disableBlockStreaming: true,
        },
        finalize: (result?: { observedReplyDelivery?: boolean }) =>
          visible || result?.observedReplyDelivery === true,
      };
    },
  };

  return boundary;
}

export function registerSaulWhatsAppDelivery(
  api: OpenClawPluginApi,
  voiceConfig: SaulVoiceConfig = {},
  deps: SaulWhatsAppDeliveryDeps = {},
): SaulWhatsAppDeliveryBoundary {
  const boundary = createSaulWhatsAppDeliveryBoundary(api, voiceConfig, deps) as SaulWhatsAppDeliveryBoundary & {
    _recordPrompt: (sessionKey: string, text: string) => void;
  };
  (globalThis as Record<string, unknown>)[DELIVERY_BOUNDARY_GLOBAL] = boundary;

  api.on('before_prompt_build', (event, context) => {
    const sessionKey = context.sessionKey;
    if (!sessionKey || chatKind(sessionKey) === 'other') return;
    const ev = event as { prompt?: unknown } | undefined;
    if (typeof ev?.prompt === 'string' && ev.prompt.trim()) {
      boundary._recordPrompt(sessionKey, ev.prompt);
    }
  });

  return boundary;
}
