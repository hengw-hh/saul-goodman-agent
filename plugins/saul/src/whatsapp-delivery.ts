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
import {
  selectSaulCompletionMoodEmoji,
  type WhatsAppReactionCoordinator,
  type WhatsAppReactionSender,
  type WhatsAppReactionTargetMeta,
} from './whatsapp-reactions.js';

export const DELIVERY_BOUNDARY_GLOBAL = '__saulDeliveryBoundaryV1';

export type WhatsAppVoicePolicy = 'adaptive' | SaulWhatsAppVoicePolicy;

const VALID_VOICE_POLICIES = new Set<WhatsAppVoicePolicy>(['adaptive', 'always', 'on_demand', 'voice_only', 'off']);

export function resolveWhatsAppVoicePolicy(raw?: string): WhatsAppVoicePolicy {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (VALID_VOICE_POLICIES.has(normalized as WhatsAppVoicePolicy)) {
    return normalized as WhatsAppVoicePolicy;
  }
  return 'adaptive';
}

export interface WhatsAppVoiceDecision {
  attach: boolean;
  reason:
    | 'policy_off'
    | 'policy_always'
    | 'inbound_voice'
    | 'explicit_request'
    | 'explicit_text_only'
    | 'policy_voice_only'
    | 'on_demand_iconic_scene'
    | 'on_demand_text_skip'
    | 'adaptive_skip_links'
    | 'adaptive_skip_structured'
    | 'adaptive_skip_short_reply'
    | 'adaptive_skip_neutral_tone'
    | 'adaptive_iconic_scene'
    | 'adaptive_expressive_scene';
  mandatory: boolean;
}

export interface WhatsAppDeliveryReceipt {
  messageId?: string;
}

export interface WhatsAppDeliveryPort {
  sessionKey: string;
  accountId: string;
  conversationId: string;
  conversationKind?: 'direct' | 'group';
  chatJid?: string;
  senderJid?: string;
  senderLabel?: string;
  messageId: string;
  inboundVoice: boolean;
  inboundText?: string;
  quotedTarget?: WhatsAppReactionTargetMeta;
  recentTargets?: WhatsAppReactionTargetMeta[];
  sendReaction?: WhatsAppReactionSender;
  pulseTyping?: () => void;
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
  reactionCoordinator?: WhatsAppReactionCoordinator;
}

const INBOUND_VOICE_MARKER_RE =
  /(?:^|\n)\[Audio(?:\s+\d+\/\d+)?\]|\[media attached:\s*[^\]]*(?:audio\/|\.ogg\b|\.opus\b|voice)/iu;

const EXPLICIT_TEXT_ONLY_RE =
  /(不要发语音|别发语音|不用发语音|不需要发语音|不要用语音|别用语音|不用语音|别发声音|只发文字|只要文字|纯文字|文字回复就行|文字就行|打字回复就行|打字就行|no\s+voice(?:\s+note)?|text\s*only|don'?t\s+send\s+(?:a\s+)?voice|without\s+voice|no\s+audio)/iu;

const EXPLICIT_VOICE_REQUEST_RE =
  /(发[一两]?[条个段句]?[英文中文]*语音|来[一两]?[条个段句]?[英文中文]*语音|回[我一两]?[条个段句]?[英文中文]*语音|发语音|发条语音|发个语音|语音说|语音回复|语音回答|语音播报|语音消息|语音聊聊?|用语音|说给我听|讲给我听|念给我听|念出来|读出来|说出来|听听你的?声音|听一下你的?声音|听你说话|开腔|声演|原声演绎|(?:为什么|为啥|怎么|咋|干嘛).{0,8}(?:不发|没发|没有|没|不回).{0,4}语音|voice\s*note|voice\s*message|voice\s*reply|send\s*(?:me\s*)?(?:a\s*)?(?:voice|audio)|reply\s*(?:with|in)\s*(?:voice|audio)|speak\s*(?:to\s*me|aloud|this|it)|read\s*(?:this|it)?\s*aloud|say\s*(?:this|it)\s*(?:out\s*loud|aloud|in\s*voice)|in\s+saul(?:'s)?\s+voice|audio\s*(?:reply|version|clip))/iu;

const ICONIC_SCENE_REQUEST_RE =
  /(复刻|演绎|名场面|演一段|台词秀|better call saul\s*(?:commercial|ad)|chicanery|lightning bolts|squat cobbler|cucumber water|bagman)/iu;

const LINKS_BLOCK_RE = /(?:https?:\/\/|参考链接\s*[:：]|^sources?\s*[:：])/imu;
const LIST_ITEM_LINE_RE = /^\s*(?:[-*+]|\d+[.)])\s+/u;
const EXPRESSIVE_STYLES = new Set(['pitch', 'indignant', 'courtroom', 'empathetic', 'serious', 'whisper']);
const ADAPTIVE_MIN_ENGLISH_CHARS = 240;

const PROMPT_CACHE_MAX = 512;
const PROMPT_CACHE_TTL_MS = 15 * 60_000;
const SETTLED_MAX = 1024;
const SETTLED_TTL_MS = 30 * 60_000;

const CURRENT_MESSAGE_MARKER_RE = /\[Current message[^\]]*\]\s*/iu;
const GROUP_HISTORY_BLOCK_RE = /\[Chat messages since[^\]]*\][\s\S]*?(?=\[Current message[^\]]*\]|$)/giu;
const REPLIED_BLOCK_RE = /\[Replied message[^\]]*\][\s\S]*?(?=\n\n|$)/giu;

/** Isolate only the current user message so earlier group chat history or quoted messages cannot poison voice intent detection. */
export function extractCurrentTurnPrompt(rawPrompt?: string): string {
  const raw = String(rawPrompt ?? '').trim();
  if (!raw) return '';
  const currentMatch = CURRENT_MESSAGE_MARKER_RE.exec(raw);
  if (currentMatch) {
    return raw.slice(currentMatch.index + currentMatch[0].length).replace(REPLIED_BLOCK_RE, '').trim();
  }
  return raw.replace(GROUP_HISTORY_BLOCK_RE, '').replace(REPLIED_BLOCK_RE, '').trim();
}

export function hasInboundVoiceSignal(inboundVoice: boolean, userPrompt?: string): boolean {
  if (inboundVoice === true) return true;
  const prompt = extractCurrentTurnPrompt(userPrompt);
  return prompt.length > 0 && INBOUND_VOICE_MARKER_RE.test(prompt);
}

function isStructuredReply(replyText: string): boolean {
  if (!replyText) return false;
  if (replyText.includes('```')) return true;
  let listLines = 0;
  for (const line of replyText.split(/\r?\n/u)) {
    if (LIST_ITEM_LINE_RE.test(line)) {
      listLines++;
      if (listLines >= 3) return true;
    }
  }
  return false;
}

/**
 * Deterministic, scene-aware WhatsApp outbound voice policy (zero visible control tags):
 * - 'off': never attach voice notes.
 * - 'always': always attach English PTT voice note first, then paired bilingual text.
 * - Inbound voice note: MANDATORY paired voice + text (unless policy === 'off').
 * - 'voice_only': attach voice only when inbound turn is a voice note.
 * - Explicit text-only request: skip voice.
 * - Explicit voice request: MANDATORY paired voice + text even on short replies.
 * - 'on_demand': attach voice on iconic scene requests; skip ordinary text.
 * - Default ('adaptive'): attach voice on iconic scenes or substantive expressive replies (>=240 EN chars);
 *   skip links/sources, code/structured lists, short replies, and neutral tone.
 */
export function decideWhatsAppVoice(params: {
  inboundVoice: boolean;
  userPrompt?: string;
  replyText?: string;
  policy?: WhatsAppVoicePolicy;
}): WhatsAppVoiceDecision {
  const policy = resolveWhatsAppVoicePolicy(params.policy);
  if (policy === 'off') return { attach: false, reason: 'policy_off', mandatory: false };
  if (policy === 'always') return { attach: true, reason: 'policy_always', mandatory: true };

  const prompt = extractCurrentTurnPrompt(params.userPrompt);
  if (hasInboundVoiceSignal(params.inboundVoice, prompt)) {
    return { attach: true, reason: 'inbound_voice', mandatory: true };
  }
  if (policy === 'voice_only') return { attach: false, reason: 'policy_voice_only', mandatory: false };
  if (prompt && EXPLICIT_TEXT_ONLY_RE.test(prompt)) {
    return { attach: false, reason: 'explicit_text_only', mandatory: false };
  }
  if (prompt && EXPLICIT_VOICE_REQUEST_RE.test(prompt)) {
    return { attach: true, reason: 'explicit_request', mandatory: true };
  }
  if (policy === 'on_demand') {
    if (prompt && ICONIC_SCENE_REQUEST_RE.test(prompt)) {
      return { attach: true, reason: 'on_demand_iconic_scene', mandatory: false };
    }
    return { attach: false, reason: 'on_demand_text_skip', mandatory: false };
  }

  // Adaptive scene-aware policy
  if (prompt && ICONIC_SCENE_REQUEST_RE.test(prompt)) {
    return { attach: true, reason: 'adaptive_iconic_scene', mandatory: false };
  }
  const replyText = String(params.replyText ?? '').trim();
  if (replyText && LINKS_BLOCK_RE.test(replyText)) {
    return { attach: false, reason: 'adaptive_skip_links', mandatory: false };
  }
  if (isStructuredReply(replyText)) {
    return { attach: false, reason: 'adaptive_skip_structured', mandatory: false };
  }
  const english = extractEnglishForTts(replyText);
  if (english.length < ADAPTIVE_MIN_ENGLISH_CHARS) {
    return { attach: false, reason: 'adaptive_skip_short_reply', mandatory: false };
  }
  const style = selectSaulSpeechStyle(replyText);
  if (EXPRESSIVE_STYLES.has(style)) {
    return { attach: true, reason: 'adaptive_expressive_scene', mandatory: false };
  }
  return { attach: false, reason: 'adaptive_skip_neutral_tone', mandatory: false };
}

/**
 * Boolean wrapper over `decideWhatsAppVoice`.
 */
export function shouldAttachWhatsAppVoice(params: {
  inboundVoice: boolean;
  userPrompt?: string;
  replyText?: string;
  policy?: WhatsAppVoicePolicy;
}): boolean {
  return decideWhatsAppVoice(params).attach;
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
  const reactionCoordinator = deps.reactionCoordinator;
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
      const resolvedKind: 'direct' | 'group' =
        port.conversationKind ?? (chatKind(port.sessionKey) === 'group' ? 'group' : 'direct');
      const resolvedChatJid = (port.chatJid ?? port.conversationId ?? '').trim();

      if (reactionCoordinator && resolvedChatJid && port.messageId) {
        reactionCoordinator.registerTurnContext({
          sessionKey: port.sessionKey,
          chatJid: resolvedChatJid,
          conversationKind: resolvedKind,
          current: {
            messageId: port.messageId,
            ...(resolvedKind === 'group' && port.senderJid ? { participant: port.senderJid } : {}),
            fromMe: false,
            ...(port.senderLabel ? { senderLabel: port.senderLabel } : {}),
            preview: extractCurrentTurnPrompt(promptHint),
          },
          ...(port.quotedTarget ? { quoted: port.quotedTarget } : {}),
          ...(port.recentTargets ? { recent: port.recentTargets } : {}),
          ...(port.sendReaction ? { sendReaction: port.sendReaction } : {}),
        });
      }

      const finishThinkingSafe = (outcome: 'done' | 'error', replaceEmoji?: string) => {
        if (reactionCoordinator && port.messageId) {
          void reactionCoordinator
            .finishThinking(
              port.sessionKey,
              port.messageId,
              outcome,
              replaceEmoji ? { replaceEmoji } : undefined,
            )
            .catch(() => undefined);
        }
      };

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
        const decision = decideWhatsAppVoice({
          inboundVoice: port.inboundVoice,
          userPrompt: promptHint,
          replyText,
          policy: effectivePolicy,
        });
        const wantVoice = voiceConfig.voiceEnabled !== false && decision.attach;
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
          if (voiceState.outcome === 'sent') {
            port.pulseTyping?.();
          }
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
          const completionMood = selectSaulCompletionMoodEmoji({
            userPrompt: extractCurrentTurnPrompt(promptHint),
            replyText,
            speechStyle: selectSaulSpeechStyle(replyText),
            previousEmoji: reactionCoordinator?.getLastCompletionMood(port.sessionKey),
          });
          finishThinkingSafe('done', completionMood);
        } catch (err) {
          if (!visible) settledTurns.delete(deliveryKey);
          finishThinkingSafe('error');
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
              voiceReason: decision.reason,
              voiceMandatory: decision.mandatory,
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
            voiceReason: decision.reason,
            voiceMandatory: decision.mandatory,
            englishChars,
            marginTo900,
            marginTo1200,
            ...(voiceState.fallbackReason ? { fallbackReason: voiceState.fallbackReason } : {}),
          },
        });
        api.logger.info(
          `saul_whatsapp delivered policy=${effectivePolicy} inboundVoice=${port.inboundVoice} voice=${voiceState.outcome} voiceReason=${decision.reason} voiceMandatory=${decision.mandatory} textSent=true`,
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
          onReplyStart: () => {
            port.start();
            if (reactionCoordinator && port.messageId) {
              void reactionCoordinator
                .beginThinking(port.sessionKey, port.messageId)
                .then((res) => {
                  if (!visible && res.status === 'ok') port.pulseTyping?.();
                })
                .catch(() => undefined);
            }
          },
          onSettled: () => {
            port.stop();
            finishThinkingSafe(visible ? 'done' : 'error');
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
          onError: () => {
            finishThinkingSafe('error');
            api.logger.warn('saul_whatsapp delivery boundary failed closed');
          },
        },
        replyOptions: {
          disableBlockStreaming: true,
        },
        finalize: (result?: { observedReplyDelivery?: boolean }) => {
          const delivered = visible || result?.observedReplyDelivery === true;
          finishThinkingSafe(delivered ? 'done' : 'error');
          return delivered;
        },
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
