import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canDecideApprovalInChat,
  isAuthorizedOwnerApprover,
  normalizePhoneDigits,
  parseApprovalShortcut,
  stripLeadingMentions,
} from '../src/approval-commands.js';

const OWNER_E164 = '+15055034455';
const OTHER_E164 = '+15055039999';

test('parseApprovalShortcut parses exact Chinese and English commands with case normalization', () => {
  assert.deepEqual(parseApprovalShortcut('批准 SA-7F3K2'), { action: 'approve', approvalId: 'SA-7F3K2' });
  assert.deepEqual(parseApprovalShortcut('同意 sa-7f3k2'), { action: 'approve', approvalId: 'SA-7F3K2' });
  assert.deepEqual(parseApprovalShortcut('确认 SA-7F3K2'), { action: 'approve', approvalId: 'SA-7F3K2' });
  assert.deepEqual(parseApprovalShortcut('approve SA-7F3K2'), { action: 'approve', approvalId: 'SA-7F3K2' });
  assert.deepEqual(parseApprovalShortcut('  APPROVE   sa-abc23456  '), { action: 'approve', approvalId: 'SA-ABC23456' });
  assert.deepEqual(parseApprovalShortcut('拒绝 SA-7F3K2'), { action: 'reject', approvalId: 'SA-7F3K2' });
  assert.deepEqual(parseApprovalShortcut('reject sa-9z8y7'), { action: 'reject', approvalId: 'SA-9Z8Y7' });
  assert.deepEqual(parseApprovalShortcut('取消 SA-7F3K2'), { action: 'cancel', approvalId: 'SA-7F3K2' });
  assert.deepEqual(parseApprovalShortcut('cancel SA-7F3K2'), { action: 'cancel', approvalId: 'SA-7F3K2' });
});

test('parseApprovalShortcut strips leading mentions and OpenClaw history wrappers', () => {
  assert.deepEqual(parseApprovalShortcut('@Saul 批准 SA-7F3K2'), { action: 'approve', approvalId: 'SA-7F3K2' });
  assert.deepEqual(parseApprovalShortcut('@索尔 拒绝 SA-7F3K2'), { action: 'reject', approvalId: 'SA-7F3K2' });
  assert.deepEqual(parseApprovalShortcut('@saul_goodman approve sa-7f3k2'), { action: 'approve', approvalId: 'SA-7F3K2' });
  assert.deepEqual(parseApprovalShortcut('@+15055034455 取消 SA-7F3K2'), { action: 'cancel', approvalId: 'SA-7F3K2' });

  const wrapped = [
    '[Chat messages since your last reply - for context]',
    '[WhatsApp +15055039999 2026-12-20 14:00]: 批准 SA-11111',
    '',
    '[Current message - respond to this]',
    '[WhatsApp +15055034455 2026-12-20 14:05] Owner (+15055034455): @Saul 批准 SA-7F3K2',
  ].join('\n');
  assert.equal(stripLeadingMentions(wrapped), '批准 SA-7F3K2');
  assert.deepEqual(parseApprovalShortcut(wrapped), { action: 'approve', approvalId: 'SA-7F3K2' });

  const wrappedCasual = [
    '[Chat messages since your last reply - for context]',
    '[WhatsApp +15055034455 2026-12-20 14:00]: 批准 SA-11111',
    '',
    '[Current message - respond to this]',
    '[WhatsApp +15055034455 2026-12-20 14:05]: 我只是在讨论这个编号 SA-11111',
  ].join('\n');
  assert.equal(parseApprovalShortcut(wrappedCasual), undefined);
});

test('parseApprovalShortcut rejects casual sentences, invalid IDs, and multi-line text', () => {
  const rejected = [
    '',
    '批准',
    '批准 SA-12',
    '批准 SA-123456789',
    '我觉得可以批准 SA-7F3K2 吧',
    'please approve SA-7F3K2 later',
    '批准 SA-7F3K2\n顺便删掉其他记录',
    'Alice: 批准 SA-7F3K2',
    null,
    undefined,
    12345,
  ];
  for (const input of rejected) {
    assert.equal(parseApprovalShortcut(input), undefined, `expected undefined for ${JSON.stringify(input)}`);
  }
});

test('normalizePhoneDigits accepts E.164 and WhatsApp user JIDs only', () => {
  assert.equal(normalizePhoneDigits(OWNER_E164), '15055034455');
  assert.equal(normalizePhoneDigits('whatsapp:+15055034455'), '15055034455');
  assert.equal(normalizePhoneDigits('15055034455@s.whatsapp.net'), '15055034455');
  assert.equal(normalizePhoneDigits('15055034455:12@s.whatsapp.net'), '15055034455');
  assert.equal(normalizePhoneDigits('15055034455@c.us'), '15055034455');
  assert.equal(normalizePhoneDigits('15055034455@g.us'), undefined);
  assert.equal(normalizePhoneDigits('*'), undefined);
  assert.equal(normalizePhoneDigits('Saul Goodman'), undefined);
  assert.equal(normalizePhoneDigits('Saul +15055034455'), undefined);
  assert.equal(normalizePhoneDigits('12345'), undefined);
  assert.equal(normalizePhoneDigits('1234567890123456'), undefined);
});

test('isAuthorizedOwnerApprover enforces strict Owner allowlist and fails closed on WhatsApp', () => {
  assert.deepEqual(
    isAuthorizedOwnerApprover({
      senderIsOwner: true,
      senderE164: OWNER_E164,
      channel: 'whatsapp',
      allowFrom: [OWNER_E164],
    }),
    { authorized: true, reason: 'ok' },
  );

  assert.deepEqual(
    isAuthorizedOwnerApprover({
      senderIsOwner: true,
      senderId: '15055034455:4@s.whatsapp.net',
      channel: 'whatsapp',
      allowFrom: [OWNER_E164],
    }),
    { authorized: true, reason: 'ok' },
  );

  assert.deepEqual(
    isAuthorizedOwnerApprover({
      senderIsOwner: false,
      senderE164: OTHER_E164,
      channel: 'whatsapp',
      allowFrom: [OWNER_E164],
    }),
    { authorized: false, reason: 'not_owner' },
  );

  assert.deepEqual(
    isAuthorizedOwnerApprover({
      senderIsOwner: true,
      senderE164: OTHER_E164,
      channel: 'whatsapp',
      allowFrom: [OWNER_E164],
    }),
    { authorized: false, reason: 'not_in_owner_allowlist' },
  );

  assert.deepEqual(
    isAuthorizedOwnerApprover({
      senderIsOwner: true,
      senderId: 'Saul Goodman (Owner)',
      channel: 'whatsapp',
      allowFrom: [OWNER_E164],
    }),
    { authorized: false, reason: 'not_in_owner_allowlist' },
  );

  assert.deepEqual(
    isAuthorizedOwnerApprover({
      senderIsOwner: true,
      senderE164: OWNER_E164,
      senderId: '15055039999@s.whatsapp.net',
      channel: 'whatsapp',
      allowFrom: [OWNER_E164],
    }),
    { authorized: false, reason: 'not_in_owner_allowlist' },
  );

  assert.deepEqual(
    isAuthorizedOwnerApprover({
      senderIsOwner: true,
      senderE164: OWNER_E164,
      channel: 'whatsapp',
      allowFrom: [],
    }),
    { authorized: false, reason: 'whatsapp_allowlist_missing' },
  );

  assert.deepEqual(
    isAuthorizedOwnerApprover({
      senderIsOwner: true,
      senderE164: OWNER_E164,
      channel: 'whatsapp',
      allowFrom: ['*'],
    }),
    { authorized: false, reason: 'whatsapp_allowlist_missing' },
  );

  assert.deepEqual(
    isAuthorizedOwnerApprover({
      senderIsOwner: true,
      senderE164: OWNER_E164,
      channel: 'whatsapp',
    }),
    { authorized: false, reason: 'whatsapp_allowlist_missing' },
  );

  assert.deepEqual(
    isAuthorizedOwnerApprover({
      senderIsOwner: true,
      channel: 'web',
    }),
    { authorized: true, reason: 'ok' },
  );
});

test('canDecideApprovalInChat prevents group chats from deciding private or cross-group approvals', () => {
  assert.deepEqual(canDecideApprovalInChat('group', 'private'), {
    allowed: false,
    reason: 'group_cannot_decide_private',
  });
  assert.deepEqual(canDecideApprovalInChat('group', 'public'), { allowed: true });
  assert.deepEqual(
    canDecideApprovalInChat('group', 'public', {
      approvalChatKind: 'group',
      approvalSessionKeyHash: 'aaaa1111bbbb2222',
      currentSessionKeyHash: 'aaaa1111bbbb2222',
    }),
    { allowed: true },
  );
  assert.deepEqual(
    canDecideApprovalInChat('group', 'public', {
      approvalChatKind: 'group',
      approvalSessionKeyHash: 'aaaa1111bbbb2222',
      currentSessionKeyHash: 'cccc3333dddd4444',
    }),
    { allowed: false, reason: 'group_session_mismatch' },
  );
  assert.deepEqual(
    canDecideApprovalInChat('group', 'public', {
      approvalChatKind: 'direct',
      approvalSessionKeyHash: 'dmhash1111222233',
      currentSessionKeyHash: 'cccc3333dddd4444',
    }),
    { allowed: false, reason: 'group_session_mismatch' },
  );
  assert.deepEqual(
    canDecideApprovalInChat('direct', 'public', {
      approvalChatKind: 'group',
      approvalSessionKeyHash: 'aaaa1111bbbb2222',
      currentSessionKeyHash: 'dmhash1111222233',
    }),
    { allowed: true },
  );
  assert.deepEqual(canDecideApprovalInChat('direct', 'private'), { allowed: true });
  assert.deepEqual(canDecideApprovalInChat('direct', 'public'), { allowed: true });
  assert.deepEqual(canDecideApprovalInChat('other', 'public'), {
    allowed: false,
    reason: 'unsupported_chat_kind',
  });
  assert.deepEqual(canDecideApprovalInChat('other', 'private'), {
    allowed: false,
    reason: 'unsupported_chat_kind',
  });
});
