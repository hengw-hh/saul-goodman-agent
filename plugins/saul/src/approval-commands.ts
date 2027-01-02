export type ApprovalShortcutAction = 'approve' | 'reject' | 'cancel';

export interface ParsedApprovalShortcut {
  action: ApprovalShortcutAction;
  approvalId: string;
}

export interface OwnerApproverInput {
  senderIsOwner?: boolean;
  senderId?: string;
  senderE164?: string;
  channel?: string;
  allowFrom?: readonly string[];
}

export interface OwnerApproverResult {
  authorized: boolean;
  reason: 'ok' | 'not_owner' | 'whatsapp_allowlist_missing' | 'not_in_owner_allowlist';
}

export type ApprovalChatKind = 'direct' | 'group' | 'other';
export type ApprovalScope = 'private' | 'public';

export interface ChatDecisionCheckResult {
  allowed: boolean;
  reason?: 'group_cannot_decide_private' | 'group_session_mismatch' | 'unsupported_chat_kind';
}

export interface ChatDecisionContextOptions {
  approvalChatKind?: ApprovalChatKind;
  approvalSessionKeyHash?: string;
  currentSessionKeyHash?: string;
}

const HISTORY_CURRENT_MARKER_RE =
  /\[(?:Current message|Latest message|New message)(?:[^\]]*)\]\s*:?\s*/giu;
const HISTORY_BLOCK_MARKER_RE =
  /\[Chat messages since your last reply[^\]]*\]/iu;
const LEADING_TRANSPORT_ENVELOPE_RE =
  /^\s*\[(?:WhatsApp|Telegram|Signal|Discord|Slack|SMS|from)\b[^\]]*\]\s*/iu;
const LEADING_SENDER_WRAPPER_RE =
  /^(?:\+?\d[\d\s().-]{5,18}|[A-Za-z0-9_.\-+() ]{1,40}(?:\(\+?[\d\s().-]{6,20}\)))\s*[:：]\s*/u;
const LEADING_MENTION_RE =
  /^(?:@(?:saul_goodman|saul|索尔|\+?\d{7,15})(?:[\s,:：]+|$))+/iu;
const SHORTCUT_RE =
  /^(批准|同意|确认|approve|拒绝|reject|取消|cancel)\s+(SA-[A-Z0-9]{5,8})$/iu;

const PHONE_BODY_RE = /^\+?[\d\s().-]+$/u;

/**
 * Strip OpenClaw group-history wrappers, transport headers, wrapper sender prefixes,
 * and leading Saul mention tokens before parsing an exact approval shortcut command.
 */
export function stripLeadingMentions(text: string): string {
  let out = String(text ?? '');
  let hadWrapper = false;

  // If OpenClaw included a group-history block, take only the current message section.
  const currentMatches = [...out.matchAll(HISTORY_CURRENT_MARKER_RE)];
  if (currentMatches.length > 0) {
    const last = currentMatches[currentMatches.length - 1]!;
    out = out.slice((last.index ?? 0) + last[0].length);
    hadWrapper = true;
  } else if (HISTORY_BLOCK_MARKER_RE.test(out)) {
    // History envelope present without an explicit [Current message] marker:
    // drop lines until after the closing blank line / marker block so history lines never trigger approvals.
    const parts = out.split(/\r?\n\s*\r?\n/u);
    if (parts.length > 1) {
      out = parts[parts.length - 1]!;
      hadWrapper = true;
    } else {
      out = out.replace(HISTORY_BLOCK_MARKER_RE, '');
      hadWrapper = true;
    }
  }

  out = out.trim();

  // Strip leading transport envelope headers such as "[WhatsApp +15055034455 2026-...]".
  while (LEADING_TRANSPORT_ENVELOPE_RE.test(out)) {
    out = out.replace(LEADING_TRANSPORT_ENVELOPE_RE, '').trimStart();
    hadWrapper = true;
  }

  // Only strip a "<Sender>:" prefix when a transport/history wrapper was actually present.
  if (hadWrapper) {
    const strippedSender = out.replace(LEADING_SENDER_WRAPPER_RE, '');
    if (strippedSender !== out) {
      out = strippedSender.trimStart();
    }
  }

  // Strip leading mention tokens like "@Saul", "@索尔", "@saul_goodman", "@+15055034455".
  out = out.replace(LEADING_MENTION_RE, '').trim();

  return out;
}

/**
 * Parse an exact, single-line approval shortcut command (case-insensitive ASCII).
 * Casual sentences or multi-line messages are deliberately rejected to prevent accidental triggers.
 */
export function parseApprovalShortcut(rawText: unknown): ParsedApprovalShortcut | undefined {
  if (typeof rawText !== 'string') return undefined;
  const cleaned = stripLeadingMentions(rawText);
  if (!cleaned || /[\r\n]/u.test(cleaned)) return undefined;

  const match = SHORTCUT_RE.exec(cleaned);
  if (!match) return undefined;

  const verb = match[1]!.toLowerCase();
  const approvalId = match[2]!.toUpperCase();

  let action: ApprovalShortcutAction;
  if (verb === '拒绝' || verb === 'reject') {
    action = 'reject';
  } else if (verb === '取消' || verb === 'cancel') {
    action = 'cancel';
  } else {
    action = 'approve';
  }

  return { action, approvalId };
}

/**
 * Normalize an E.164 phone number or WhatsApp user JID into plain digits (7-15 digits).
 * Returns undefined for wildcards, group JIDs, display names, or non-phone strings.
 */
export function normalizePhoneDigits(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let value = raw.trim();
  if (!value || value === '*') return undefined;

  const lower = value.toLowerCase();
  if (lower.includes('@g.us') || lower.includes('@broadcast') || lower.includes('@newsletter')) {
    return undefined;
  }

  if (lower.startsWith('whatsapp:')) {
    value = value.slice('whatsapp:'.length).trim();
  }

  const atIdx = value.indexOf('@');
  if (atIdx !== -1) {
    const domain = value.slice(atIdx + 1).toLowerCase();
    if (domain !== 's.whatsapp.net' && domain !== 'c.us') {
      return undefined;
    }
    value = value.slice(0, atIdx);
    // Strip optional multi-device suffix (e.g. "15055034455:12").
    const colonIdx = value.indexOf(':');
    if (colonIdx !== -1) {
      value = value.slice(0, colonIdx);
    }
  }

  if (!PHONE_BODY_RE.test(value)) return undefined;

  const digits = value.replace(/\D/gu, '');
  if (digits.length < 7 || digits.length > 15) return undefined;
  return digits;
}

/**
 * Strict code-level Owner allowlist check for approval shortcut commands.
 * Display names, nicknames, and LLM judgement are never trusted.
 */
export function isAuthorizedOwnerApprover(input: OwnerApproverInput): OwnerApproverResult {
  if (input.senderIsOwner !== true) {
    return { authorized: false, reason: 'not_owner' };
  }

  const channel = String(input.channel ?? '').trim().toLowerCase();
  const hasAllowFromArray = Array.isArray(input.allowFrom);
  const rawAllowFrom = hasAllowFromArray ? input.allowFrom! : [];
  const normalizedAllow = new Set<string>();
  for (const entry of rawAllowFrom) {
    const digits = normalizePhoneDigits(entry);
    if (digits) normalizedAllow.add(digits);
  }

  if (channel === 'whatsapp') {
    if (normalizedAllow.size === 0) {
      return { authorized: false, reason: 'whatsapp_allowlist_missing' };
    }
  }

  const shouldCheckAllowlist = channel === 'whatsapp' || rawAllowFrom.length > 0;
  if (!shouldCheckAllowlist) {
    return { authorized: true, reason: 'ok' };
  }

  if (normalizedAllow.size === 0) {
    return { authorized: false, reason: 'whatsapp_allowlist_missing' };
  }

  const e164Digits = normalizePhoneDigits(input.senderE164);
  const idDigits = normalizePhoneDigits(input.senderId);

  // Reject conflicting phone identities rather than accepting either blindly.
  if (e164Digits && idDigits && e164Digits !== idDigits) {
    return { authorized: false, reason: 'not_in_owner_allowlist' };
  }

  const candidate = e164Digits ?? idDigits;
  if (!candidate || !normalizedAllow.has(candidate)) {
    return { authorized: false, reason: 'not_in_owner_allowlist' };
  }

  return { authorized: true, reason: 'ok' };
}

/**
 * Enforce chat-kind and group-session isolation when deciding an approval.
 * - Group chats must never approve, reject, or cancel a private-scope approval.
 * - Group chats may only decide public approvals that originated in that exact same group session.
 */
export function canDecideApprovalInChat(
  chatKind: ApprovalChatKind,
  approvalScope: ApprovalScope,
  opts?: ChatDecisionContextOptions,
): ChatDecisionCheckResult {
  if (chatKind !== 'direct' && chatKind !== 'group') {
    return { allowed: false, reason: 'unsupported_chat_kind' };
  }
  if (chatKind === 'group' && approvalScope === 'private') {
    return { allowed: false, reason: 'group_cannot_decide_private' };
  }
  if (chatKind === 'group') {
    if (opts?.approvalChatKind && opts.approvalChatKind !== 'group') {
      return { allowed: false, reason: 'group_session_mismatch' };
    }
    if (
      opts?.approvalSessionKeyHash &&
      opts?.currentSessionKeyHash &&
      opts.approvalSessionKeyHash !== opts.currentSessionKeyHash
    ) {
      return { allowed: false, reason: 'group_session_mismatch' };
    }
  }
  return { allowed: true };
}
