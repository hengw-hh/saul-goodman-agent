const DEFAULT_MIN_SENDER_GAP_MS = 8_000;
const DEFAULT_PASSIVE_COOLDOWN_MS = 15_000;
const DEFAULT_CHAIN_WINDOW_MS = 120_000;
const DEFAULT_MAX_NON_OWNER_CHAIN = 2;
const DEFAULT_RATE_WINDOW_MS = 180_000;
const DEFAULT_MAX_NON_OWNER_PER_WINDOW = 3;
const DEFAULT_COOLDOWN_MS = 180_000;
const MAX_TRACKED_GROUPS = 512;

const BILINGUAL_BOT_ECHO_RE =
  /(?:\*\*English[：:]\*\*[\s\S]{10,}\*\*中文[：:]\*\*|^English[：:]\s[\s\S]{10,}\n中文[：:])/mu;

export function normalizeSenderToken(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  const noDevice = trimmed.replace(/:\d+@/u, '@');
  const beforeAt = noDevice.includes('@') ? noDevice.slice(0, noDevice.indexOf('@')) : noDevice;
  const digits = beforeAt.replace(/[^\d]/gu, '');
  if (digits.length >= 7 && digits.length <= 15 && /^\+?\d+$/u.test(beforeAt.replace(/[\s()-]/gu, ''))) {
    return `+${digits}`;
  }
  return noDevice;
}

export function parseBlockedSenders(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,;]+/u) : [];
  const set = new Set();
  for (const item of list) {
    const token = normalizeSenderToken(item);
    if (token) set.add(token);
  }
  return set;
}

export function isWhatsAppAntiLoopEnabled(env = process.env) {
  const raw = String(env?.SAUL_WHATSAPP_ANTI_LOOP ?? '').trim().toLowerCase();
  if (!raw) return true;
  return raw !== 'false' && raw !== '0' && raw !== 'off' && raw !== 'no';
}

export function looksLikeSaulBilingualEcho(body) {
  return BILINGUAL_BOT_ECHO_RE.test(String(body ?? ''));
}

export function createWhatsAppGroupAntiLoopGuard(opts = {}) {
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now();
  const envRef = opts.env ?? process.env;
  const minSenderGapMs = opts.minSenderGapMs ?? DEFAULT_MIN_SENDER_GAP_MS;
  const passiveCooldownMs = opts.passiveCooldownMs ?? DEFAULT_PASSIVE_COOLDOWN_MS;
  const chainWindowMs = opts.chainWindowMs ?? DEFAULT_CHAIN_WINDOW_MS;
  const maxNonOwnerChain = opts.maxNonOwnerChain ?? DEFAULT_MAX_NON_OWNER_CHAIN;
  const rateWindowMs = opts.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
  const maxNonOwnerPerWindow = opts.maxNonOwnerPerWindow ?? DEFAULT_MAX_NON_OWNER_PER_WINDOW;
  const cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const blockedSenders =
    opts.blockedSenders !== undefined
      ? parseBlockedSenders(opts.blockedSenders)
      : parseBlockedSenders(envRef.SAUL_WHATSAPP_BLOCKED_SENDERS ?? '');

  function isEnabled() {
    if (typeof opts.enabled === 'boolean') return opts.enabled;
    return isWhatsAppAntiLoopEnabled(envRef);
  }

  const groups = new Map();

  function getGroupState(groupId) {
    let state = groups.get(groupId);
    if (!state) {
      state = {
        nonOwnerChainCount: 0,
        lastNonOwnerReplyAt: 0,
        lastNonOwnerSenderKey: '',
        nonOwnerReplyTimes: [],
        cooldownUntil: 0,
      };
      groups.set(groupId, state);
      while (groups.size > MAX_TRACKED_GROUPS) {
        const oldest = groups.keys().next().value;
        if (oldest === undefined) break;
        groups.delete(oldest);
      }
    } else {
      // Refresh LRU position
      groups.delete(groupId);
      groups.set(groupId, state);
    }
    return state;
  }

  function senderTokens(event) {
    const out = [];
    for (const candidate of [event.senderE164, event.senderJid, event.senderLid]) {
      const token = normalizeSenderToken(candidate);
      if (token && !out.includes(token)) out.push(token);
    }
    return out;
  }

  function noteOwnerActivity(groupId) {
    if (!groupId) return;
    const state = getGroupState(groupId);
    state.nonOwnerChainCount = 0;
    state.cooldownUntil = 0;
    state.nonOwnerReplyTimes = [];
    state.lastNonOwnerSenderKey = '';
  }

  function evaluate(event) {
    if (!isEnabled()) {
      return { allow: true, reason: 'anti_loop_disabled', storeHistory: true };
    }
    const now = nowFn();
    const groupId = String(event?.groupId ?? '').trim() || 'default-group';

    // Layer 1: Hard self-echo & bilingual bot output guard (never bypassed, even for owner)
    if (event?.fromMe === true || event?.senderOverlapsSelf === true) {
      return { allow: false, reason: 'self_echo', storeHistory: false };
    }
    if (looksLikeSaulBilingualEcho(event?.body)) {
      return { allow: false, reason: 'bilingual_bot_echo', storeHistory: false };
    }

    const tokens = senderTokens(event ?? {});
    const primarySender = tokens[0] ?? 'unknown';

    // Layer 2: Explicit blocked bot sender list (SAUL_WHATSAPP_BLOCKED_SENDERS)
    if (tokens.some((token) => blockedSenders.has(token))) {
      return { allow: false, reason: 'blocked_sender', storeHistory: true };
    }

    const state = getGroupState(groupId);

    // Layer 3a: Owner always bypasses non-owner loop limits and resets any cooldown
    if (event?.isOwner === true) {
      noteOwnerActivity(groupId);
      return { allow: true, reason: 'owner_allowed', storeHistory: true };
    }

    // Layer 3b: Active group cooldown after tripping anti-loop breaker
    if (now < state.cooldownUntil) {
      return { allow: false, reason: 'group_cooldown_active', storeHistory: true };
    }

    // Expire stale chain state when enough quiet time has passed
    if (state.lastNonOwnerReplyAt > 0 && now - state.lastNonOwnerReplyAt > chainWindowMs) {
      state.nonOwnerChainCount = 0;
    }
    state.nonOwnerReplyTimes = state.nonOwnerReplyTimes.filter((ts) => now - ts <= rateWindowMs);

    // Layer 3c: Same non-owner rapid ping-pong protection (classic bot-to-bot latency < 8s)
    if (
      state.lastNonOwnerSenderKey &&
      state.lastNonOwnerSenderKey === primarySender &&
      now - state.lastNonOwnerReplyAt < minSenderGapMs
    ) {
      return { allow: false, reason: 'sender_ping_pong_too_fast', storeHistory: true };
    }

    // Layer 3d: Passive keyword trigger spacing for non-owners (prevents casual multi-bot snowballing)
    if (
      event?.explicitMention !== true &&
      state.lastNonOwnerReplyAt > 0 &&
      now - state.lastNonOwnerReplyAt < passiveCooldownMs
    ) {
      return { allow: false, reason: 'passive_keyword_cooldown', storeHistory: true };
    }

    // Layer 3e: Consecutive non-owner chain circuit breaker (trips on 3rd consecutive non-owner turn)
    if (state.nonOwnerChainCount >= maxNonOwnerChain) {
      state.cooldownUntil = now + cooldownMs;
      state.nonOwnerChainCount = 0;
      return { allow: false, reason: 'non_owner_chain_tripped', storeHistory: true };
    }

    // Layer 3f: Per-group non-owner rate window cap (stops multiple bots taking turns)
    if (state.nonOwnerReplyTimes.length >= maxNonOwnerPerWindow) {
      state.cooldownUntil = now + cooldownMs;
      state.nonOwnerChainCount = 0;
      return { allow: false, reason: 'group_non_owner_rate_limit', storeHistory: true };
    }

    // Allowed: record non-owner trigger
    state.nonOwnerChainCount += 1;
    state.lastNonOwnerReplyAt = now;
    state.lastNonOwnerSenderKey = primarySender;
    state.nonOwnerReplyTimes.push(now);
    return { allow: true, reason: 'allowed', storeHistory: true };
  }

  return {
    evaluate,
    noteOwnerActivity,
    isEnabled,
    blockedCount: blockedSenders.size,
  };
}
