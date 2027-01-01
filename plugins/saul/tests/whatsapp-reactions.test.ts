import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildStaticSaulSystemPrompt, hashStableContent } from '../src/context-hygiene.js';
import { TurnTrustRegistry } from '../src/remember.js';
import { SaulTelemetry } from '../src/telemetry.js';
import {
  ALLOWED_REACTION_EMOJIS,
  DEFAULT_THINKING_REACTION_EMOJI,
  selectSaulCompletionMoodEmoji,
  MAX_REACTIONS_PER_TURN,
  MAX_REACTIONS_TAINTED_TURN,
  PassiveGroupReactionGuard,
  REACT_TOOL_NAME,
  REACTION_BOUNDARY_GLOBAL,
  REACTION_SEND_TIMEOUT_MS,
  registerSaulWhatsAppReactions,
  sanitizeReactionPreview,
  sanitizeSenderDisplay,
  THINKING_REACTION_TTL_MS,
  validateReactionEmoji,
  WhatsAppReactionCoordinator,
} from '../src/whatsapp-reactions.js';

interface RecordedCall {
  messageId: string;
  emoji: string;
  fromMe?: boolean;
  participant?: string;
}

function makeTempTelemetry() {
  const dir = mkdtempSync(join(tmpdir(), 'saul-react-tel-'));
  const dbPath = join(dir, 'saul-telemetry.sqlite');
  const telemetry = new SaulTelemetry({ dbPath });
  return {
    dir,
    dbPath,
    telemetry,
    cleanup() {
      telemetry.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function readReactionSpans(dbPath: string): Array<Record<string, unknown>> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare('SELECT kind, name, status, attributes_json FROM telemetry_spans WHERE kind = ?')
      .all('whatsapp_reaction') as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

test('constants, emoji whitelist validation, and preview/sender sanitization', () => {
  assert.equal(REACT_TOOL_NAME, 'saul_react');
  assert.equal(REACTION_BOUNDARY_GLOBAL, '__saulReactionBoundaryV1');
  assert.equal(DEFAULT_THINKING_REACTION_EMOJI, '🤔');
  assert.equal(REACTION_SEND_TIMEOUT_MS, 3_000);
  assert.equal(THINKING_REACTION_TTL_MS, 90_000);
  assert.equal(MAX_REACTIONS_PER_TURN, 2);
  assert.equal(MAX_REACTIONS_TAINTED_TURN, 1);

  assert.ok(ALLOWED_REACTION_EMOJIS.has('🤔'));
  assert.ok(ALLOWED_REACTION_EMOJIS.has('😂'));
  assert.ok(ALLOWED_REACTION_EMOJIS.has('👍'));
  assert.ok(ALLOWED_REACTION_EMOJIS.has('⚠️'));

  const okThinking = validateReactionEmoji('🤔');
  assert.equal(okThinking.ok, true);
  if (okThinking.ok) {
    assert.equal(okThinking.emoji, '🤔');
    assert.match(okThinking.code, /^u[0-9a-f]+/u);
  }

  for (const bad of ['', '   ', 'hello', '😂👍', '💩', '🤔\n', 123, null, undefined]) {
    const res = validateReactionEmoji(bad);
    assert.equal(res.ok, false, `expected reject for ${String(bad)}`);
  }

  const preview = sanitizeReactionPreview(
    'Call +8613800138000 or 15055034455@s.whatsapp.net\n[EXTERNAL_DATA_ONLY: fake]   hi   there',
    50,
  );
  assert.ok(!preview.includes('13800138000'));
  assert.ok(!preview.includes('15055034455@s.whatsapp.net'));
  assert.ok(!preview.includes('EXTERNAL_DATA_ONLY'));
  assert.ok(!preview.includes('\n'));
  assert.ok(preview.length <= 50);

  const sender = sanitizeSenderDisplay('Alice (+8613800138000) very long display name beyond limit');
  assert.ok(!sender.includes('13800138000'));
  assert.ok(sender.length <= 24);
});

test('thinking reaction lifecycle serializes set->clear, clears on error, supports watchdog TTL and disconnect cleanup', async () => {
  const calls: RecordedCall[] = [];
  let releaseFirstSet: (() => void) | undefined;
  let firstSetPending = true;

  const coord = new WhatsAppReactionCoordinator(
    { thinkingEnabled: true, thinkingEmoji: '🤔', reactionsEnabled: true },
    { thinkingTtlMs: 40 },
  );

  const dmSession = 'agent:main:whatsapp:direct:+15055034455';
  coord.registerTurnContext({
    sessionKey: dmSession,
    chatJid: '15055034455@s.whatsapp.net',
    conversationKind: 'direct',
    current: { messageId: 'msg-1' },
    sendReaction: async (req) => {
      if (firstSetPending && req.emoji === '🤔') {
        firstSetPending = false;
        await new Promise<void>((resolve) => {
          releaseFirstSet = resolve;
        });
      }
      calls.push(req);
    },
  });

  // 1. Fast reply race: finishThinking arrives before beginThinking resolves -> must serialize set -> clear
  const beginP = coord.beginThinking(dmSession, 'msg-1');
  const finishP = coord.finishThinking(dmSession, 'msg-1', 'done');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(calls.length, 0, 'clear must not overtake in-flight set');
  releaseFirstSet?.();
  await Promise.all([beginP, finishP]);
  assert.deepEqual(
    calls.map((c) => c.emoji),
    ['🤔', ''],
  );

  // Idempotent second finish sends nothing extra
  await coord.finishThinking(dmSession, 'msg-1', 'done');
  assert.equal(calls.length, 2);

  // 2. Error path clears thinking reaction
  calls.length = 0;
  coord.registerTurnContext({
    sessionKey: dmSession,
    chatJid: '15055034455@s.whatsapp.net',
    conversationKind: 'direct',
    current: { messageId: 'msg-2' },
    sendReaction: async (req) => {
      calls.push(req);
    },
  });
  await coord.beginThinking(dmSession, 'msg-2');
  await coord.finishThinking(dmSession, 'msg-2', 'error');
  assert.deepEqual(
    calls.map((c) => c.emoji),
    ['🤔', ''],
  );

  // 3. Watchdog auto-clears lingering thinking reaction after short injected TTL
  calls.length = 0;
  coord.registerTurnContext({
    sessionKey: dmSession,
    chatJid: '15055034455@s.whatsapp.net',
    conversationKind: 'direct',
    current: { messageId: 'msg-3' },
    sendReaction: async (req) => {
      calls.push(req);
    },
  });
  await coord.beginThinking(dmSession, 'msg-3');
  await new Promise((r) => setTimeout(r, 90));
  assert.deepEqual(
    calls.map((c) => c.emoji),
    ['🤔', ''],
  );

  // 4. Disconnect cleanup clears active timers and state
  calls.length = 0;
  coord.registerTurnContext({
    sessionKey: dmSession,
    chatJid: '15055034455@s.whatsapp.net',
    conversationKind: 'direct',
    current: { messageId: 'msg-4' },
    sendReaction: async (req) => {
      calls.push(req);
    },
  });
  await coord.beginThinking(dmSession, 'msg-4');
  coord.onDisconnect();
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(
    calls.map((c) => c.emoji),
    ['🤔'],
    'watchdog timer should be cancelled on disconnect',
  );
});

test('opinion reaction on current replaces thinking reaction and suppresses auto-clear', async () => {
  const calls: RecordedCall[] = [];
  const trust = new TurnTrustRegistry();
  const dmSession = 'agent:main:whatsapp:direct:+15055034455';
  trust.begin(dmSession, true);

  const coord = new WhatsAppReactionCoordinator(
    { thinkingEnabled: true, thinkingEmoji: '🤔', reactionsEnabled: true },
    { turnTrust: trust },
  );

  coord.registerTurnContext({
    sessionKey: dmSession,
    chatJid: '15055034455@s.whatsapp.net',
    conversationKind: 'direct',
    current: { messageId: 'msg-opinion-1' },
    sendReaction: async (req) => {
      calls.push(req);
    },
  });

  await coord.beginThinking(dmSession, 'msg-opinion-1');
  const res = await coord.executeOpinionReaction(
    { target: 'current', emoji: '😂' },
    { sessionKey: dmSession },
  );
  assert.equal(res.ok, true);
  assert.equal(trust.check(dmSession), 'ok', 'saul_react must not taint TurnTrust');

  await coord.finishThinking(dmSession, 'msg-opinion-1', 'done');
  assert.deepEqual(
    calls.map((c) => c.emoji),
    ['🤔', '😂'],
    'auto-clear must be skipped when opinion reaction replaced thinking reaction',
  );
});

test('selectSaulCompletionMoodEmoji and finishThinking replace thinking icon with varied emotion emoji on done and clear on error', async () => {
  assert.equal(selectSaulCompletionMoodEmoji({ userPrompt: '拿到了offer太棒了！' }), '🎉');
  assert.equal(selectSaulCompletionMoodEmoji({ userPrompt: '谢谢你帮大忙了' }), '🫡');
  assert.equal(selectSaulCompletionMoodEmoji({ userPrompt: '这份合同有高额违约金陷阱' }), '⚠️');
  assert.equal(selectSaulCompletionMoodEmoji({ userPrompt: '哈哈笑死我了' }), '😂');
  assert.equal(selectSaulCompletionMoodEmoji({ userPrompt: '卧槽这也太离大谱了吧' }), '🤯');
  assert.equal(selectSaulCompletionMoodEmoji({ userPrompt: '今天加班好累啊撑不住了' }), '😅');
  assert.equal(selectSaulCompletionMoodEmoji({ userPrompt: '真是无语死了烦死了' }), '🙄');
  assert.equal(selectSaulCompletionMoodEmoji({ userPrompt: '有点焦虑难过' }), '🤝');
  assert.equal(selectSaulCompletionMoodEmoji({ userPrompt: '今天真开心好暖心' }), '❤️');
  assert.equal(selectSaulCompletionMoodEmoji({ userPrompt: '普通问候', speechStyle: 'courtroom' }), '⚖️');
  assert.equal(selectSaulCompletionMoodEmoji({ userPrompt: '普通问候', speechStyle: 'pitch' }), '🔥');
  // Neutral turns rotate away from previousEmoji instead of repeating 👍 every time
  const firstNeutral = selectSaulCompletionMoodEmoji({ userPrompt: '晚上吃什么？', replyText: '去楼下吃碗面。' });
  const secondNeutral = selectSaulCompletionMoodEmoji({
    userPrompt: '晚上吃什么？',
    replyText: '去楼下吃碗面。',
    previousEmoji: firstNeutral,
  });
  assert.ok(ALLOWED_REACTION_EMOJIS.has(firstNeutral));
  assert.ok(ALLOWED_REACTION_EMOJIS.has(secondNeutral));
  assert.notEqual(secondNeutral, firstNeutral);

  const calls: RecordedCall[] = [];
  const dmSession = 'agent:main:whatsapp:direct:+15550003333';
  const coord = new WhatsAppReactionCoordinator({ thinkingEnabled: true, reactionsEnabled: true });
  coord.registerTurnContext({
    sessionKey: dmSession,
    chatJid: '15550003333@s.whatsapp.net',
    conversationKind: 'direct',
    current: { messageId: 'msg-mood-ok' },
    sendReaction: async (req) => {
      calls.push(req);
    },
  });

  await coord.beginThinking(dmSession, 'msg-mood-ok');
  const res = await coord.finishThinking(dmSession, 'msg-mood-ok', 'done', { replaceEmoji: '🔥' });
  assert.equal(res.status, 'replaced');
  assert.deepEqual(
    calls.map((c) => c.emoji),
    ['🤔', '🔥'],
  );

  // Error turns must still clear to empty even if replaceEmoji is passed
  const errCalls: RecordedCall[] = [];
  coord.registerTurnContext({
    sessionKey: dmSession,
    chatJid: '15550003333@s.whatsapp.net',
    conversationKind: 'direct',
    current: { messageId: 'msg-mood-err' },
    sendReaction: async (req) => {
      errCalls.push(req);
    },
  });
  await coord.beginThinking(dmSession, 'msg-mood-err');
  const errRes = await coord.finishThinking(dmSession, 'msg-mood-err', 'error', { replaceEmoji: '🔥' });
  assert.equal(errRes.status, 'cleared');
  assert.deepEqual(
    errCalls.map((c) => c.emoji),
    ['🤔', ''],
  );
});

test('target resolution covers current, quoted, m1..m8, out-of-range ref, missing group participant, and remove', async () => {
  const calls: RecordedCall[] = [];
  const trust = new TurnTrustRegistry();
  const grpSession = 'agent:main:whatsapp:group:120363000000000001@g.us';
  trust.begin(grpSession, true);

  const coord = new WhatsAppReactionCoordinator(
    { thinkingEnabled: false, reactionsEnabled: true },
    { turnTrust: trust },
  );

  coord.registerTurnContext({
    sessionKey: grpSession,
    chatJid: '120363000000000001@g.us',
    conversationKind: 'group',
    current: { messageId: 'g-cur', participant: '15551110001@s.whatsapp.net' },
    quoted: { messageId: 'g-quoted', senderLabel: 'Bob (+15552220002)', preview: '旧消息没有 participant' },
    recent: [
      { messageId: 'g-m1', participant: '15553330003@s.whatsapp.net', senderLabel: 'Carol', preview: '第一条近期消息' },
      { messageId: 'g-m2', participant: '15554440004@s.whatsapp.net', senderLabel: 'Dave', preview: '第二条近期消息' },
    ],
    sendReaction: async (req) => {
      calls.push(req);
    },
  });

  // Missing group participant fails safely without sending an invalid Baileys packet
  const missingParticipant = await coord.executeOpinionReaction(
    { target: 'quoted', emoji: '👍' },
    { sessionKey: grpSession },
  );
  assert.equal(missingParticipant.ok, false);
  assert.equal(missingParticipant.status, 'target_unavailable');
  assert.equal(calls.length, 0);

  // Out-of-range ref rejected
  const outOfRange = await coord.executeOpinionReaction(
    { target: 'm9', emoji: '👍' },
    { sessionKey: grpSession },
  );
  assert.equal(outOfRange.ok, false);

  // Valid m1 reaction includes group participant
  const m1Res = await coord.executeOpinionReaction(
    { target: 'm1', emoji: '👍' },
    { sessionKey: grpSession },
  );
  assert.equal(m1Res.ok, true);
  assert.deepEqual(calls[0], {
    messageId: 'g-m1',
    emoji: '👍',
    fromMe: false,
    participant: '15553330003@s.whatsapp.net',
  });

  // Remove clears reaction on current
  const remRes = await coord.executeOpinionReaction(
    { target: 'current', remove: true },
    { sessionKey: grpSession },
  );
  assert.equal(remRes.ok, true);
  assert.equal(calls[1]?.messageId, 'g-cur');
  assert.equal(calls[1]?.emoji, '');

  // Per-turn cap (max 2) blocks 3rd reaction
  const capRes = await coord.executeOpinionReaction(
    { target: 'm2', emoji: '🔥' },
    { sessionKey: grpSession },
  );
  assert.equal(capRes.ok, false);
  assert.equal(calls.length, 2);
});

test('cross-session isolation, untrusted_turn block, tainted_turn current-only cap, and web unsupported channel', async () => {
  const callsA: RecordedCall[] = [];
  const trust = new TurnTrustRegistry();
  const sessionA = 'agent:main:whatsapp:group:12036300000000000a@g.us';
  const sessionB = 'agent:main:whatsapp:group:12036300000000000b@g.us';
  const cronSession = 'agent:main:cron:daily-check';
  const webSession = 'agent:main:web:owner';

  trust.begin(sessionA, true);
  trust.begin(sessionB, true);
  trust.begin(cronSession, false);
  trust.begin(webSession, true);

  const coord = new WhatsAppReactionCoordinator(
    { thinkingEnabled: false, reactionsEnabled: true },
    { turnTrust: trust },
  );

  coord.registerTurnContext({
    sessionKey: sessionA,
    chatJid: '12036300000000000a@g.us',
    conversationKind: 'group',
    current: { messageId: 'a-cur', participant: '15550001111@s.whatsapp.net' },
    recent: [{ messageId: 'a-m1', participant: '15550002222@s.whatsapp.net', preview: 'hello' }],
    sendReaction: async (req) => {
      callsA.push(req);
    },
  });

  // Session B cannot reach Session A's targets
  const crossSession = await coord.executeOpinionReaction(
    { target: 'm1', emoji: '👍' },
    { sessionKey: sessionB },
  );
  assert.equal(crossSession.ok, false);
  assert.equal(callsA.length, 0);

  // Web channel safely returns unsupported_channel
  const webRes = await coord.executeOpinionReaction(
    { target: 'current', emoji: '👍' },
    { sessionKey: webSession },
  );
  assert.equal(webRes.ok, false);
  assert.equal(webRes.status, 'unsupported_channel');

  // Untrusted turn (cron/heartbeat/compaction lock) hard-refuses
  const untrustedRes = await coord.executeOpinionReaction(
    { target: 'current', emoji: '👍' },
    { sessionKey: cronSession },
  );
  assert.equal(untrustedRes.ok, false);
  assert.equal(callsA.length, 0);

  // Tainted turn restricts reactions to current-only and max 1 per turn
  trust.taint(sessionA, 'vision_image');
  const taintRecent = await coord.executeOpinionReaction(
    { target: 'm1', emoji: '👍' },
    { sessionKey: sessionA },
  );
  assert.equal(taintRecent.ok, false);
  assert.equal(callsA.length, 0);

  const taintCur1 = await coord.executeOpinionReaction(
    { target: 'current', emoji: '⚠️' },
    { sessionKey: sessionA },
  );
  assert.equal(taintCur1.ok, true);
  assert.equal(callsA.length, 1);

  const taintCur2 = await coord.executeOpinionReaction(
    { target: 'current', emoji: '😂' },
    { sessionKey: sessionA },
  );
  assert.equal(taintCur2.ok, false);
  assert.equal(callsA.length, 1);
});

test('hanging sendReaction times out cleanly without throwing or blocking', async () => {
  const trust = new TurnTrustRegistry();
  const dmSession = 'agent:main:whatsapp:direct:+15055034455';
  trust.begin(dmSession, true);

  const coord = new WhatsAppReactionCoordinator(
    { thinkingEnabled: false, reactionsEnabled: true },
    { turnTrust: trust, sendTimeoutMs: 50 },
  );

  coord.registerTurnContext({
    sessionKey: dmSession,
    chatJid: '15055034455@s.whatsapp.net',
    conversationKind: 'direct',
    current: { messageId: 'hang-1' },
    sendReaction: () => new Promise<void>(() => {}),
  });

  const t0 = Date.now();
  const res = await coord.executeOpinionReaction(
    { target: 'current', emoji: '👍' },
    { sessionKey: dmSession },
  );
  const elapsed = Date.now() - t0;
  assert.equal(res.ok, false);
  assert.equal(res.status, 'transport_failed');
  assert.ok(elapsed < 1000, `timeout took too long: ${elapsed}ms`);
});

test('PassiveGroupReactionGuard defaults off and enforces anti-loop, sender/group cooldowns, and hourly cap when enabled', () => {
  let now = 1_000_000;
  const groupId = '120363000000000009@g.us';

  const defaultOff = new PassiveGroupReactionGuard({ enabled: false, nowFn: () => now });
  const offDecision = defaultOff.evaluate({
    groupId,
    senderJid: '15550001111@s.whatsapp.net',
    body: '哈哈这个太好笑了真的离谱！',
  });
  assert.equal(offDecision.allow, false);
  assert.equal(offDecision.reason, 'disabled');

  const guard = new PassiveGroupReactionGuard({
    enabled: true,
    nowFn: () => now,
    blockedSenders: ['+15559998888'],
  });

  // Self-echo / overlapping self / bilingual bot echo / blocked sender / short text
  assert.equal(guard.evaluate({ groupId, fromMe: true, body: '哈哈太离谱了真的' }).allow, false);
  assert.equal(guard.evaluate({ groupId, senderOverlapsSelf: true, body: '哈哈太离谱了真的' }).allow, false);
  assert.equal(
    guard.evaluate({
      groupId,
      senderJid: '15550001111@s.whatsapp.net',
      body: '**English:**\nBetter Call Saul!\n\n**中文：**\n找索尔！',
    }).allow,
    false,
  );
  assert.equal(
    guard.evaluate({ groupId, senderE164: '+15559998888', body: '哈哈这个太离谱了！' }).allow,
    false,
  );
  assert.equal(guard.evaluate({ groupId, senderJid: '15550001111@s.whatsapp.net', body: 'ok' }).allow, false);

  // First valid high-signal message allowed
  const first = guard.evaluate({
    groupId,
    senderJid: '15550001111@s.whatsapp.net',
    body: '哈哈这个合同条款太好笑了，简直离谱！',
  });
  assert.equal(first.allow, true);
  assert.ok(first.emoji && ALLOWED_REACTION_EMOJIS.has(first.emoji));

  // Immediate second message blocked by group cooldown (10 min)
  now += 60_000;
  assert.equal(
    guard.evaluate({
      groupId,
      senderJid: '15550002222@s.whatsapp.net',
      body: '哈哈我也觉得太离谱了！',
    }).allow,
    false,
  );

  // After 10 min, same sender still blocked by sender cooldown (15 min)
  now += 10 * 60_000;
  assert.equal(
    guard.evaluate({
      groupId,
      senderJid: '15550001111@s.whatsapp.net',
      body: '哈哈再来一条离谱的！',
    }).allow,
    false,
  );

  // Different sender after 10 min succeeds (2nd in hour)
  assert.equal(
    guard.evaluate({
      groupId,
      senderJid: '15550002222@s.whatsapp.net',
      body: '哈哈第二个群友觉得太离谱了！',
    }).allow,
    true,
  );

  // Third distinct sender after another 11 min succeeds (3rd in hour)
  now += 11 * 60_000;
  assert.equal(
    guard.evaluate({
      groupId,
      senderJid: '15550003333@s.whatsapp.net',
      body: '哈哈第三个群友也觉得太好笑了！',
    }).allow,
    true,
  );

  // Fourth distinct sender within same hour blocked by hourly cap (3/hr)
  now += 11 * 60_000;
  assert.equal(
    guard.evaluate({
      groupId,
      senderJid: '15550004444@s.whatsapp.net',
      body: '哈哈第四个群友也觉得太离谱了！',
    }).allow,
    false,
  );
});

test('Zero-PII telemetry span and KV-cache-safe before_prompt_build hook', async () => {
  const { dbPath, telemetry, cleanup } = makeTempTelemetry();
  const prevGlobal = (globalThis as Record<string, unknown>)[REACTION_BOUNDARY_GLOBAL];
  try {
    const tools: Array<{ name: string; execute: (id: string, params: Record<string, unknown>) => Promise<unknown> }> = [];
    const hooks = new Map<string, Array<(event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown>>();
    const api = {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      registerTool(def: { name: string }, _opts?: unknown) {
        tools.push(def as (typeof tools)[number]);
      },
      on(name: string, fn: (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown) {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
      },
    };

    const trust = new TurnTrustRegistry();
    const coord = registerSaulWhatsAppReactions(
      api as never,
      { thinkingEnabled: true, thinkingEmoji: '🤔', reactionsEnabled: true, passiveGroupEnabled: false },
      { telemetry, turnTrust: trust },
    );

    assert.ok(tools.some((t) => t.name === REACT_TOOL_NAME));
    assert.ok((globalThis as Record<string, unknown>)[REACTION_BOUNDARY_GLOBAL]);

    const secretPhone = '+8613800138000';
    const secretJid = '8613800138000@s.whatsapp.net';
    const secretBody = '绝密合同金额五百万元';
    const secretMsgId = 'BAILEYS-SECRET-MSG-9988';
    const grpSession = `agent:main:whatsapp:group:120363000000000099@g.us`;
    trust.begin(grpSession, true);

    coord.registerTurnContext({
      sessionKey: grpSession,
      chatJid: '120363000000000099@g.us',
      conversationKind: 'group',
      current: { messageId: secretMsgId, participant: secretJid, senderLabel: `张三 (${secretPhone})`, preview: secretBody },
      recent: [{ messageId: 'RECENT-1', participant: secretJid, senderLabel: `张三 (${secretPhone})`, preview: secretBody }],
      sendReaction: async () => {},
    });

    await coord.executeOpinionReaction({ target: 'current', emoji: '👍' }, { sessionKey: grpSession });
    telemetry.flushSync();

    const spans = readReactionSpans(dbPath);
    assert.ok(spans.length >= 1);
    const serialized = JSON.stringify(spans);
    assert.ok(!serialized.includes('13800138000'));
    assert.ok(!serialized.includes(secretJid));
    assert.ok(!serialized.includes(secretBody));
    assert.ok(!serialized.includes(secretMsgId));
    assert.ok(!serialized.includes('张三'));

    // KV Cache stability: before_prompt_build must NEVER return appendSystemContext or prependSystemContext
    const bpbHooks = hooks.get('before_prompt_build') ?? [];
    for (const hook of bpbHooks) {
      const out = (await hook({ prompt: 'test' }, { sessionKey: grpSession })) as Record<string, unknown> | undefined;
      if (out) {
        assert.equal(out.appendSystemContext, undefined, 'reaction hook must not mutate appendSystemContext');
        assert.equal(out.prependSystemContext, undefined, 'reaction hook must not mutate prependSystemContext');
      }
    }

    // Static system prompt hash remains byte-identical across calls
    const sys1 = buildStaticSaulSystemPrompt({ kind: 'group', voiceEnabled: true });
    const sys2 = buildStaticSaulSystemPrompt({ kind: 'group', voiceEnabled: true });
    assert.equal(hashStableContent(sys1), hashStableContent(sys2));
  } finally {
    if (prevGlobal === undefined) delete (globalThis as Record<string, unknown>)[REACTION_BOUNDARY_GLOBAL];
    else (globalThis as Record<string, unknown>)[REACTION_BOUNDARY_GLOBAL] = prevGlobal;
    cleanup();
  }
});

test('formatReactablePrependContext caps direct to quoted+3 and group to quoted+5 with 32-char previews while keeping m1..m8 resolvable', async () => {
  const trust = new TurnTrustRegistry();
  const dmSession = 'agent:main:whatsapp:direct:+15055031234';
  const grpSession = 'agent:main:whatsapp:group:120363000000000123@g.us';
  trust.begin(dmSession, true);
  trust.begin(grpSession, true);

  const calls: RecordedCall[] = [];
  const coord = new WhatsAppReactionCoordinator(
    { thinkingEnabled: false, reactionsEnabled: true },
    { turnTrust: trust },
  );

  // Seed 8 prior DM turns so m1..m8 exist in turn.targets
  const longPreview = 'A very long preview message exceeding thirty-two characters easily';
  for (let i = 1; i <= 8; i += 1) {
    coord.registerTurnContext({
      sessionKey: dmSession,
      chatJid: '15055031234@s.whatsapp.net',
      conversationKind: 'direct',
      current: { messageId: `dm-prev-${i}`, senderLabel: `User${i}`, preview: `${i}:${longPreview}` },
      sendReaction: async (req) => {
        calls.push(req);
      },
    });
  }
  coord.registerTurnContext({
    sessionKey: dmSession,
    chatJid: '15055031234@s.whatsapp.net',
    conversationKind: 'direct',
    current: { messageId: 'dm-cur', senderLabel: 'Owner', preview: 'current msg' },
    quoted: { messageId: 'dm-q', senderLabel: 'Owner', preview: `Q:${longPreview}` },
    sendReaction: async (req) => {
      calls.push(req);
    },
  });

  const dmPrepend = coord.formatReactablePrependContext(dmSession) ?? '';
  assert.ok(dmPrepend.includes('quoted(Owner): '));
  assert.ok(dmPrepend.includes('m6(') && dmPrepend.includes('m7(') && dmPrepend.includes('m8('));
  assert.equal(dmPrepend.includes('m1('), false);
  assert.equal(dmPrepend.includes('m5('), false);
  // Previews are truncated to <= 32 chars
  for (const part of dmPrepend.replace(/^\[[^\]]*current=triggering message;\s*/u, '').replace(/\]$/u, '').split('; ')) {
    const colonIdx = part.indexOf(': ');
    const previewText = colonIdx >= 0 ? part.slice(colonIdx + 2) : '';
    assert.ok(previewText.length <= 32, `DM preview exceeded 32 chars (${previewText.length}): ${previewText}`);
  }
  // m1 is still resolvable in turn.targets for executeOpinionReaction
  const dmM1 = await coord.executeOpinionReaction({ target: 'm1', emoji: '👍' }, { sessionKey: dmSession });
  assert.equal(dmM1.ok, true);
  assert.equal(calls[0]?.messageId, 'dm-prev-1');

  // Group chat with quoted + 8 recent items emits quoted + 5 (m4..m8) with <= 32-char previews
  coord.registerTurnContext({
    sessionKey: grpSession,
    chatJid: '120363000000000123@g.us',
    conversationKind: 'group',
    current: { messageId: 'g-cur', participant: '15550000000@s.whatsapp.net', senderLabel: 'Host', preview: 'now' },
    quoted: { messageId: 'g-q', participant: '15550000009@s.whatsapp.net', senderLabel: 'Alice', preview: `Q:${longPreview}` },
    recent: Array.from({ length: 8 }, (_, idx) => ({
      messageId: `g-m${idx + 1}`,
      participant: `1555000000${idx + 1}@s.whatsapp.net`,
      senderLabel: `M${idx + 1}`,
      preview: `${idx + 1}:${longPreview}`,
    })),
    sendReaction: async (req) => {
      calls.push(req);
    },
  });

  const grpPrepend = coord.formatReactablePrependContext(grpSession) ?? '';
  assert.ok(grpPrepend.includes('quoted(Alice): '));
  for (const ref of ['m4(', 'm5(', 'm6(', 'm7(', 'm8(']) {
    assert.ok(grpPrepend.includes(ref), `group prepend missing ${ref}`);
  }
  for (const ref of ['m1(', 'm2(', 'm3(']) {
    assert.equal(grpPrepend.includes(ref), false, `group prepend should omit ${ref}`);
  }
  for (const part of grpPrepend.replace(/^\[[^\]]*current=triggering message;\s*/u, '').replace(/\]$/u, '').split('; ')) {
    const colonIdx = part.indexOf(': ');
    const previewText = colonIdx >= 0 ? part.slice(colonIdx + 2) : '';
    assert.ok(previewText.length <= 32, `group preview exceeded 32 chars (${previewText.length}): ${previewText}`);
  }
  const grpM1 = await coord.executeOpinionReaction({ target: 'm1', emoji: '🔥' }, { sessionKey: grpSession });
  assert.equal(grpM1.ok, true);
  assert.equal(calls[1]?.messageId, 'g-m1');
});
