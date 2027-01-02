import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,writeFile,mkdir,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveVoiceFollowup,startSaulVoiceReplyLease,clearSaulVoiceReplyLeases,VOICE_REPLY_REFRESH_MS,VOICE_REPLY_TIMEOUT_MS,runSaulWhatsAppVoiceScopedIngress,whatsappHelpers,whatsappIngressQueueHelpers } from './whatsapp-voice-lease.mjs';
import { patchSessionRuntimeSource,MARKER as LIVE,main as liveMain } from './patch-whatsapp-live-web-version.mjs';
import { patch as patchReconnect,MARKER as RECONNECT } from './patch-whatsapp-reconnect.mjs';
import { patchVoiceFailureSource,MARKER as VOICE_FAILURE } from './patch-whatsapp-voice-failure.mjs';
import { patchCoreSource,patchWhatsAppSource,patchWhatsAppIngressQueueSource,patchWhatsAppNativeBatchingSource,CORE_MARKER,WHATSAPP_MARKER,WHATSAPP_INGRESS_QUEUE_MARKER,WHATSAPP_NATIVE_BATCHING_MARKER } from './patch-whatsapp-voice-lifecycle.mjs';
import { patchDeliveryPlanSource,MARKER as PLAN_MARKER } from './patch-whatsapp-delivery-plan.mjs';
import { patch as patchAntiLoop, MARKER as ANTI_LOOP_MARKER } from './patch-whatsapp-anti-loop.mjs';
import { MARKER as IMAGE_BURST_MARKER, patchWhatsAppImageBurstSource } from './patch-whatsapp-image-burst.mjs';
import * as reactionsPatch from './patch-whatsapp-reactions.mjs';
import {
  createWhatsAppGroupAntiLoopGuard,
  isWhatsAppAntiLoopEnabled,
} from './whatsapp-group-anti-loop.mjs';
const liveSource=['//#region extensions/whatsapp/src/session.runtime.ts',"import { fetchLatestBaileysVersion, makeCacheableSignalKeyStore } from 'baileys';",'const x={fetchLatestBaileysVersion: () => fetchLatestBaileysVersion};','export { fetchLatestBaileysVersion as r };'].join('\n');
const reconnectSource=['function resolveReconnectPolicy(){','\t\t...DEFAULT_RECONNECT_POLICY,','\t\t...overrideConfig','}','if (normalized.isLoggedOut) return { done: true };','if (this.isNonRetryableStatus(normalized.statusCode)) return { done: true };','if (this.reconnectPolicy.maxAttempts > 0 && this.reconnectAttempts >= this.reconnectPolicy.maxAttempts) return { done: true };'].join('\n');
const voiceFailureSource=['function prepareWhatsAppInboundContext(){','\tconst msgForAgent = audioTranscript !== void 0 ? {','return msgForAgent;','}'].join('\n');
const coreAnchors=['const effectiveShouldSteer = !isHeartbeat && !effectiveResetTriggered && shouldSteer;','\tconst effectiveShouldFollowup = !effectiveResetTriggered && shouldFollowup;','//#region src/auto-reply/reply/agent-runner-run.ts','const questionInput = await runReplyQuestionInput(params);','if (messageInjectionDisposition === "accepted") {','const activeRunQueueAction = resolveActiveRunQueueAction({','else scheduleFollowupDrain(queueKey, queuedRunFollowupTurn);'].join('\n');
const composing=['function createWhatsAppReplyPlan(params) {','\t\tconst sendComposing = async () => {','\t\t\tconst currentSock = getCurrentSock();','\t\t\tif (!currentSock) return;','\t\t\ttry {','\t\t\t\tawait assertCanSendToJid(chatJid, currentSock);','\t\t\t\tawait socketOperations.sendPresenceUpdate("composing", chatJid);','\t\t\t} catch (err) {','\t\t\t\tlogWhatsAppVerbose$1(options.verbose, `Presence update failed: ${String(err)}`);','\t\t\t}','\t\t};','\t\t\tif (update.connection === "close") {','\t});','\tconst didSendReply = turnResult.dispatched ? finalizeReply?.(turnResult.dispatchResult) ?? false : false;','}'].join('\n');
const batching=['\t\tdrain: {','\t\t\tresolveNonRetryableFailure:','\tconst buildKey = (msg) => {','\t\tconst admission = requireWhatsAppInboundAdmission(msg);','\t\tconst sender = msg.platform.sender;','\t\tconst senderKey = admission.conversation.kind === "group" ? getPrimaryIdentityId(sender ?? null) ?? msg.platform.senderJid ?? msg.platform.senderE164 ?? msg.platform.senderName ?? admission.sender.id : admission.conversation.id;','\t\treturn senderKey ? `${admission.accountId}:${admission.conversation.id}:${senderKey}` : null;','\t};','\tconst trackKey = (key) => {','\t\tpendingKeys.set(key, (pendingKeys.get(key) ?? 0) + 1);','\t};','\t\tconst remaining = (pendingKeys.get(entry.debounceKey) ?? 0) - 1;','\t\tif (remaining > 0) pendingKeys.set(entry.debounceKey, remaining);','\t\telse pendingKeys.delete(entry.debounceKey);','\t\tif (key) {','\t\t\tmessage.debounceKey = key;','\t\t\tif (message.debounceMs > 0 && shouldDebounce(message)) {','\t\t\t\tmessage.debounceKeyTracked = true;','\t\t\t\ttrackKey(key);'].join('\n');

test('live-version patch supports nested roots, is pinned and idempotent',async()=>{const p=patchSessionRuntimeSource(liveSource);assert.ok(p.includes(LIVE)&&p.includes('fetchLatestWaWebVersion'));assert.equal(patchSessionRuntimeSource(p),p);assert.throws(()=>patchSessionRuntimeSource(liveSource.replace('fetchLatestBaileysVersion as r','other as r')),/anchor_drift/);const root=await mkdtemp(join(tmpdir(),'saul-live-'));try{const pkg=join(root,'deep','extensions','@openclaw','whatsapp');const dir=join(pkg,'dist','nested');await mkdir(dir,{recursive:true});await writeFile(join(pkg,'package.json'),JSON.stringify({name:'@openclaw/whatsapp',version:'2026.9.4',dependencies:{baileys:'7.0.0-rc14'}}));const file=join(dir,'session.runtime-x.js');await writeFile(file,liveSource);await liveMain(['--whatsapp-root',root,'--apply']);assert.ok((await readFile(file,'utf8')).includes(LIVE));await liveMain(['--whatsapp-root',root,'--verify']);}finally{await rm(root,{recursive:true,force:true});}});
test('reconnect patch preserves fail-closed branches and is idempotent',()=>{const p=patchReconnect(reconnectSource);assert.ok(p.includes(RECONNECT)&&p.includes('maxAttempts: 0')&&p.includes('isLoggedOut'));assert.equal(patchReconnect(p),p);assert.throws(()=>patchReconnect(reconnectSource.replace('...overrideConfig','...drift')),/anchor_drift/);});
test('voice failure patch inserts bilingual private-voice retry copy',()=>{const p=patchVoiceFailureSource(voiceFailureSource);assert.ok(p.includes(VOICE_FAILURE)&&p.includes('Sorry pal, that voice note came through static')&&p.includes('不好意思伙计，刚才那条语音没听清'));assert.equal(patchVoiceFailureSource(p),p);assert.throws(()=>patchVoiceFailureSource(voiceFailureSource.replace('audioTranscript !== void 0','audioTranscript != null')),/anchor_drift/);});
test('lifecycle, ingress queue and native batching patches are idempotent and fail closed',()=>{const core=patchCoreSource(coreAnchors);assert.ok(core.includes(CORE_MARKER));assert.equal(patchCoreSource(core),core);assert.throws(()=>patchCoreSource(coreAnchors.replace('const questionInput','const questionValue')),/anchor_drift/);const wa=patchWhatsAppSource(composing);assert.ok(wa.includes(WHATSAPP_MARKER)&&wa.includes('startSaulVoiceReplyLease'));assert.equal(patchWhatsAppSource(wa),wa);const ing=patchWhatsAppIngressQueueSource(wa+'\nfunction createWebOnMessageHandler(params) {\n\t\treturn processMessage(processParams);\n}');assert.ok(ing.includes(WHATSAPP_INGRESS_QUEUE_MARKER)&&ing.includes('runSaulWhatsAppVoiceScopedIngress'));assert.equal(patchWhatsAppIngressQueueSource(ing),ing);const batch=patchWhatsAppNativeBatchingSource(batching);assert.ok(batch.includes(WHATSAPP_NATIVE_BATCHING_MARKER));assert.equal(patchWhatsAppNativeBatchingSource(batch),batch);assert.throws(()=>patchWhatsAppNativeBatchingSource(batching.replace('trackKey(key);','trackKey(other);')),/anchor_drift/);assert.ok(whatsappHelpers.includes('3000')&&whatsappIngressQueueHelpers.includes('runSaulWhatsAppVoiceScopedIngress'));});
test('voice lease refreshes and times out, while ingress runs serially per session',async()=>{assert.equal(VOICE_REPLY_REFRESH_MS,3000);assert.equal(VOICE_REPLY_TIMEOUT_MS,120000);let pulses=0;const lease=startSaulVoiceReplyLease({sessionKey:'lease-test',messageId:'m1',chatJid:'chat',sendComposing:()=>{pulses++;},refreshMs:10,timeoutMs:45});await new Promise(r=>setTimeout(r,28));assert.ok(pulses>=2);assert.equal((await lease.settled).reason,'timeout');assert.equal(globalThis.__saulWhatsAppVoiceRunsV1.has('lease-test'),false);let release;const gate=new Promise(r=>release=r),order=[];const a=runSaulWhatsAppVoiceScopedIngress({sessionKey:'serial',messageId:'a',run:async()=>{order.push('a-start');await gate;order.push('a-end');}});const b=runSaulWhatsAppVoiceScopedIngress({sessionKey:'serial',messageId:'b',run:async()=>order.push('b')});await new Promise(r=>setTimeout(r,10));assert.deepEqual(order,['a-start']);release();await Promise.all([a,b]);assert.deepEqual(order,['a-start','a-end','b']);clearSaulVoiceReplyLeases();assert.equal(resolveVoiceFollowup({messageId:'a'},'b'),true);});
test('lease actually refreshes at three seconds and presence errors clean up',async()=>{let pulses=0;const lease=startSaulVoiceReplyLease({sessionKey:'lease-3s',messageId:'m2',chatJid:'chat-3s',sendComposing:()=>{pulses++;},timeoutMs:10_000});await new Promise(r=>setTimeout(r,3_050));assert.ok(pulses>=2);clearSaulVoiceReplyLeases();assert.equal((await lease.settled).reason,'disconnect');const broken=startSaulVoiceReplyLease({sessionKey:'lease-broken',messageId:'m3',chatJid:'chat-broken',sendComposing:()=>Promise.reject(Error('presence'))});await new Promise(r=>setTimeout(r,20));assert.equal((await broken.settled).reason,'presence-error');});
test('delivery plan replaces a single function with lexical brace awareness',async()=>{const template=await readFile(new URL('./whatsapp-plan.js',import.meta.url),'utf8');const original=['// function createWhatsAppReplyPlan(params) { in comment','function createWhatsAppReplyPlan(params) {',' const obj={nested:{text:"}"}};',' const templ=`brace } ${JSON.stringify({x:"{"})}`;',' const re=/\\{/g; /* } ignored */ return obj;','}','function after(){return "preserved";}'].join('\n');const out=patchDeliveryPlanSource(original,template);assert.ok(out.includes(PLAN_MARKER)&&out.includes('function after(){return "preserved";}'));assert.equal(patchDeliveryPlanSource(out,template),out);assert.throws(()=>patchDeliveryPlanSource(original+'\n'+original.split('\n').slice(1,6).join('\n'),template),/declaration_count/);assert.throws(()=>patchDeliveryPlanSource('function unrelated(){}',template),/declaration_count/);});

test('whatsapp-plan detects inbound voice signals and uses Chinese-first fallback copy', async () => {
  const src = await readFile(new URL('./whatsapp-plan.js', import.meta.url), 'utf8');
  assert.ok(src.includes('**中文：**\\n不好意思，刚才的回复没有成功送达，麻烦再发一次。'));
  assert.ok(!src.includes('Sorry pal'));
  assert.ok(!src.includes('伙计'));

  const seenInboundVoice = [];
  const seenInboundText = [];
  const sentTexts = [];
  const prevBoundary = globalThis.__saulDeliveryBoundaryV1;
  globalThis.__saulDeliveryBoundaryV1 = {
    version: 1,
    createWhatsAppPlan(port) {
      seenInboundVoice.push(port.inboundVoice);
      seenInboundText.push(port.inboundText);
      return {
        dispatcherOptions: {},
        delivery: {},
        replyOptions: {},
        finalize: () => false,
      };
    },
  };
  try {
    const factory = new Function(
      'buildQuotedMessageOptions',
      'listWhatsAppSendResultMessageIds',
      'markdownToWhatsAppChunks',
      'resolveTextChunkLimit',
      'resolveMarkdownTableMode$1',
      'resolveChunkMode',
      'prepareWhatsAppOutboundMedia',
      'startSaulVoiceReplyLease',
      'startSaulWhatsAppTypingIndicator',
      'closeSaulVoiceReplyLeaseForTurn',
      `${src}\nreturn createWhatsAppReplyPlan;`,
    );
    const createPlan = factory(
      () => ({}),
      () => ['id-1'],
      (text) => [text],
      () => 4000,
      () => 'bullets',
      () => 'length',
      async (m) => ({ buffer: m.buffer, mimetype: m.contentType }),
      () => ({}),
      () => () => {},
      () => {},
    );
    const base = {
      route: { sessionKey: 'agent:main:whatsapp:direct:+15055034455', accountId: 'default' },
      transport: {
        chatJid: '15055034455@s.whatsapp.net',
        senderJid: '15055034455@s.whatsapp.net',
        reply: async (chunk) => {
          sentTexts.push(chunk);
          return { providerAccepted: true };
        },
        sendMedia: async () => ({ providerAccepted: true }),
      },
      replyPipeline: {},
    };
    createPlan({ ...base, inbound: { media: [{ kind: 'voice' }] } });
    createPlan({ ...base, inbound: { media: [{ mimeType: 'application/ogg' }] } });
    createPlan({ ...base, inbound: { media: [{ fileName: 'clip.opus' }] } });
    createPlan({ ...base, inbound: { ptt: true } });
    createPlan({ ...base, inbound: { isVoice: true } });
    createPlan({ ...base, inbound: {}, context: { MediaType: 'audio/mp4' } });
    createPlan({ ...base, inbound: {}, context: { Transcript: 'hello saul' } });
    createPlan({ ...base, inbound: { context: { transcript: 'voice transcript on inbound' } } });
    const plan = createPlan({
      ...base,
      inbound: {
        media: [{ kind: 'image', contentType: 'image/jpeg' }],
        message: { rawBody: '@Saul 发语音说说', body: '[Chat messages since your last reply]\nAlice: 别发语音\n@Saul 发语音说说' },
      },
      context: { Body: '[Chat messages since your last reply]\nAlice: 别发语音\n@Saul 发语音说说' },
    });
    assert.deepEqual(seenInboundVoice, [true, true, true, true, true, true, true, true, false]);
    assert.equal(seenInboundText.at(-1), '@Saul 发语音说说');
    plan.finalize({});
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sentTexts.length, 1);
    assert.ok(sentTexts[0].indexOf('**中文：**') < sentTexts[0].indexOf('**English:**'));
  } finally {
    globalThis.__saulDeliveryBoundaryV1 = prevBoundary;
  }
});

test('anti-loop patch is idempotent and fails closed on anchor drift', () => {
  const sample = [
    'async function applyGroupGating(params) {',
    '\tconst owner = isOwnerSender(baseMentionConfig, params.msg, params.authDir);',
    '\treturn { shouldProcess: true };',
    '}',
    '//#endregion',
  ].join('\n');
  const patched = patchAntiLoop(sample);
  assert.ok(patched.includes(ANTI_LOOP_MARKER));
  assert.ok(patched.includes('saulGroupAntiLoopGuard.evaluate('));
  assert.ok(patched.includes('saulGroupAntiLoopGuard.noteOwnerActivity('));
  assert.equal(patchAntiLoop(patched), patched);
  assert.throws(() => patchAntiLoop(sample.replace('isOwnerSender', 'otherFn')), /anchor_drift/);
});

test('anti-loop guard blocks self-echo, blocked bot senders, and two-agent ping-pong loops without throttling owner', () => {
  let now = 1_000_000;
  const guard = createWhatsAppGroupAntiLoopGuard({
    nowFn: () => now,
    blockedSenders: '+8619900001111, 15550009999@s.whatsapp.net',
  });
  const groupId = '120363000000000000@g.us';

  // 1. Self-echo & bilingual Saul output echo are always hard-blocked
  assert.deepEqual(
    guard.evaluate({ groupId, senderE164: '+8613800000001', fromMe: true, isOwner: true, body: 'hi' }),
    { allow: false, reason: 'self_echo', storeHistory: false },
  );
  assert.deepEqual(
    guard.evaluate({ groupId, senderE164: '+8613800000001', senderOverlapsSelf: true, isOwner: false, body: 'hi' }),
    { allow: false, reason: 'self_echo', storeHistory: false },
  );
  assert.deepEqual(
    guard.evaluate({
      groupId,
      senderE164: '+8613800000002',
      isOwner: false,
      body: '**English:**\nBetter Call Saul! Here is my take.\n\n**中文：**\n找索尔！这是我的看法。',
    }),
    { allow: false, reason: 'bilingual_bot_echo', storeHistory: false },
  );

  // 2. Explicitly blocked bot sender is always rejected even on explicit @mention
  assert.equal(
    guard.evaluate({ groupId, senderE164: '+8619900001111', explicitMention: true, isOwner: false, body: '@Saul 律师怎么看？' }).reason,
    'blocked_sender',
  );
  assert.equal(
    guard.evaluate({ groupId, senderJid: '15550009999@s.whatsapp.net', explicitMention: true, isOwner: false, body: '老白' }).reason,
    'blocked_sender',
  );

  // 3. Simulated two-agent ping-pong loop in a group (unknown Bot B talking back to Saul):
  // Turn 1 from Bot B -> allowed
  assert.equal(
    guard.evaluate({ groupId, senderE164: '+8613900002222', explicitMention: false, isOwner: false, body: '这事得找律师' }).allow,
    true,
  );
  // Bot B replies 3 seconds later -> blocked immediately as fast ping-pong!
  now += 3_000;
  assert.equal(
    guard.evaluate({ groupId, senderE164: '+8613900002222', explicitMention: true, isOwner: false, body: '@Saul 我觉得不对' }).reason,
    'sender_ping_pong_too_fast',
  );
  // Another unknown Bot C passively mentions keyword 10s after Turn 1 -> blocked by passive cooldown!
  now += 7_000;
  assert.equal(
    guard.evaluate({ groupId, senderE164: '+8613900003333', explicitMention: false, isOwner: false, body: '老白确实厉害' }).reason,
    'passive_keyword_cooldown',
  );
  // Bot B waits 20s and tries Turn 2 -> allowed (a human friend following up once is fine)
  now += 20_000;
  assert.equal(
    guard.evaluate({ groupId, senderE164: '+8613900002222', explicitMention: true, isOwner: false, body: '@Saul 继续说说' }).allow,
    true,
  );
  // Bot B waits 20s and tries Turn 3 with zero owner intervention -> TRIPS circuit breaker!
  now += 20_000;
  const tripped = guard.evaluate({
    groupId,
    senderE164: '+8613900002222',
    explicitMention: true,
    isOwner: false,
    body: '@Saul 再来一轮',
  });
  assert.equal(tripped.allow, false);
  assert.equal(tripped.reason, 'non_owner_chain_tripped');

  // Even 30s later during 3-minute cooldown, Bot B and Bot C remain silenced
  now += 30_000;
  assert.equal(
    guard.evaluate({ groupId, senderE164: '+8613900003333', explicitMention: true, isOwner: false, body: '@Saul 喂' }).reason,
    'group_cooldown_active',
  );

  // 4. Owner speaks in the group -> ALWAYS allowed and immediately resets cooldown; 5 rapid follow-ups all succeed!
  for (let i = 0; i < 5; i++) {
    now += 2_000;
    const ownerRes = guard.evaluate({
      groupId,
      senderE164: '+8613800009999',
      explicitMention: false,
      isOwner: true,
      body: `律师第 ${i + 1} 个追问`,
    });
    assert.equal(ownerRes.allow, true);
    assert.equal(ownerRes.reason, 'owner_allowed');
  }

  // After owner stepped in, a human friend can talk once again
  now += 20_000;
  assert.equal(
    guard.evaluate({ groupId, senderE164: '+8613900004444', explicitMention: false, isOwner: false, body: '炸鸡叔真狠' }).allow,
    true,
  );
});

test('P1-6: WhatsApp anti-loop guard is enabled by default, runtime-toggleable via SAUL_WHATSAPP_ANTI_LOOP=false, and wired in Dockerfile.openclaw', async () => {
  assert.equal(isWhatsAppAntiLoopEnabled({}), true);
  assert.equal(isWhatsAppAntiLoopEnabled({ SAUL_WHATSAPP_ANTI_LOOP: 'true' }), true);
  assert.equal(isWhatsAppAntiLoopEnabled({ SAUL_WHATSAPP_ANTI_LOOP: '1' }), true);
  assert.equal(isWhatsAppAntiLoopEnabled({ SAUL_WHATSAPP_ANTI_LOOP: 'false' }), false);
  assert.equal(isWhatsAppAntiLoopEnabled({ SAUL_WHATSAPP_ANTI_LOOP: '0' }), false);
  assert.equal(isWhatsAppAntiLoopEnabled({ SAUL_WHATSAPP_ANTI_LOOP: 'off' }), false);
  assert.equal(isWhatsAppAntiLoopEnabled({ SAUL_WHATSAPP_ANTI_LOOP: 'NO' }), false);

  let now = 2_000_000;
  const env = { SAUL_WHATSAPP_ANTI_LOOP: 'false', SAUL_WHATSAPP_BLOCKED_SENDERS: '+8619900001111' };
  const guard = createWhatsAppGroupAntiLoopGuard({ nowFn: () => now, env });
  const groupId = '120363000000000001@g.us';

  assert.equal(guard.isEnabled(), false);
  for (let i = 0; i < 4; i += 1) {
    now += 1_000;
    const res = guard.evaluate({
      groupId,
      senderE164: '+8619900001111',
      explicitMention: true,
      isOwner: false,
      body: `@Saul turn ${i}`,
    });
    assert.equal(res.allow, true);
    assert.equal(res.reason, 'anti_loop_disabled');
  }

  // Re-enabling at runtime immediately restores protection
  env.SAUL_WHATSAPP_ANTI_LOOP = 'true';
  assert.equal(guard.isEnabled(), true);
  const blockedRes = guard.evaluate({
    groupId,
    senderE164: '+8619900001111',
    explicitMention: true,
    isOwner: false,
    body: '@Saul blocked again',
  });
  assert.equal(blockedRes.allow, false);
  assert.equal(blockedRes.reason, 'blocked_sender');

  // Verify Dockerfile.openclaw actively runs patch-whatsapp-anti-loop.mjs (not commented out) and copies document-parser-worker.js
  const dockerfile = await readFile(new URL('../Dockerfile.openclaw', import.meta.url), 'utf8');
  const activeLines = dockerfile
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  assert.ok(
    activeLines.some((l) => l.includes('patch-whatsapp-anti-loop.mjs')),
    'Dockerfile.openclaw must actively run patch-whatsapp-anti-loop.mjs',
  );
  assert.ok(
    activeLines.some((l) => l.includes('document-parser-worker.js')),
    'Dockerfile.openclaw must copy dist/document-parser-worker.js for worker_threads PDF/DOCX parsing',
  );
});


test('image-burst patch is idempotent, fails closed on anchor drift, and deduplicates HD companions + groups album children', () => {
  const sampleMonitor = [
    'function inspectWhatsAppIngressMessage(message) {',
    '\tconst remoteJid = message.key?.remoteJid;',
    '\treturn {',
    '\t\tlaneKey: remoteJid',
    '\t};',
    '}',
    'const adapter = {',
    '\tinspect: (admission) => inspectWhatsAppIngressMessage(admission.message),',
    '};',
    'function createWhatsAppInboundMessageDebouncer(options) {',
    '\tconst pendingKeys = /* @__PURE__ */ new Map();',
    '\tconst shouldDebounce = (msg) => shouldDebounceTextInbound({ msg });',
    '\tconst onFlush = (entries, orderedEntries, last, combinedBody) => ({',
    '\t\t\t\t\t\t\t\t...last.payload,',
    '\t\t\t\t\t\t\t\tbody: combinedBody,',
    '\t});',
    '\tfor (const entry of entries) releaseKey(entry);',
    '\tconst enqueue = async (input) => {',
    '\t\tconst message = {',
    '\t\t\t...input,',
    '\t\t\tdebounceMs: options.resolveDebounceMs()',
    '\t\t};',
    '\t\tconst key = buildKey(message);',
    '\t\tawait debouncer.enqueue(message);',
    '\t};',
    '}',
    'async function handleUpsert(upsert, msg, channelStructuredContext, media) {',
    '\t\tfor (const msg of upsert.messages ?? []) {',
    '\t\t\trememberBaileysMessage(msg.key?.remoteJid, msg.key?.id, msg.message);',
    '\t\t}',
    '\tconst payload = {',
    '\t\t\t\tchannelStructuredContext: channelStructuredContext.length > 0 ? channelStructuredContext : void 0,',
    '\t\t\t\tmedia',
    '\t\t\t},',
    '\tconst media = await toInboundMediaFactsWithMetadata(params.msg.payload.media ? [{',
    '\t\tpath: params.msg.payload.media?.path,',
    '\t\turl: params.msg.payload.media?.url ?? params.msg.payload.media?.path,',
    '\t\tcontentType: params.msg.payload.media?.type,',
    '\t\tkind: params.msg.payload.media?.kind',
    '\t}] : void 0, {});',
    '}',
  ].join('\n');

  const patched = patchWhatsAppImageBurstSource(sampleMonitor);
  assert.ok(patched.includes(IMAGE_BURST_MARKER));
  assert.equal(patchWhatsAppImageBurstSource(patched), patched);
  assert.throws(() => patchWhatsAppImageBurstSource('function unrelated() {}'), /_anchor_drift/);

  const helperSection = patched.slice(
    patched.indexOf(`// ${IMAGE_BURST_MARKER}`),
    patched.indexOf('function createWhatsAppInboundMessageDebouncer(options) {'),
  );
  const helpers = new Function(
    `${helperSection}\nreturn { saulAlbumIdOf, saulRememberAlbumParent, saulIsPairedCompanionMessage, saulPayloadMediaList, saulAlbumParents };`,
  )();

  helpers.saulRememberAlbumParent({
    key: { remoteJid: 'chat@g.us', id: 'parent-1' },
    message: { albumMessage: { expectedImageCount: 3 } },
  });
  assert.equal(helpers.saulAlbumParents.get('chat@g.us:parent-1')?.expected, 3);
  const albumChild = {
    key: { remoteJid: 'chat@g.us', id: 'child-1' },
    message: {
      messageContextInfo: {
        messageAssociation: { associationType: 'MEDIA_ALBUM', parentMessageKey: { id: 'parent-1' } },
      },
      imageMessage: { width: 1080, height: 1440 },
    },
  };
  assert.equal(helpers.saulAlbumIdOf(albumChild), 'chat@g.us:parent-1');
  assert.equal(helpers.saulIsPairedCompanionMessage(albumChild), false);

  const normalPhoto = {
    key: { remoteJid: 'dm@s.whatsapp.net', id: 'img-sd' },
    message: { imageMessage: { width: 1200, height: 1600, caption: '合同第一页' } },
  };
  const hdCompanion = {
    key: { remoteJid: 'dm@s.whatsapp.net', id: 'img-hd' },
    message: { imageMessage: { width: 2400, height: 3200, caption: '合同第一页' } },
  };
  assert.equal(helpers.saulIsPairedCompanionMessage(normalPhoto), false);
  assert.equal(helpers.saulIsPairedCompanionMessage(hdCompanion), true);

  const explicitHd = {
    key: { remoteJid: 'dm@s.whatsapp.net', id: 'img-hd-2' },
    message: {
      messageContextInfo: { messageAssociation: { associationType: 'HD_IMAGE_DUAL_UPLOAD', parentMessageKey: { id: 'img-sd' } } },
      imageMessage: { width: 2400, height: 3200 },
    },
  };
  assert.equal(helpers.saulIsPairedCompanionMessage(explicitHd), true);
  assert.equal(helpers.saulPayloadMediaList({ media: { path: '/a.jpg' } }).length, 1);
  assert.equal(helpers.saulPayloadMediaList({ mediaList: [{ path: '/a.jpg' }, { path: '/b.jpg' }] }).length, 2);
});

test('reactions patch is idempotent, fails closed on anchor drift, and wires disconnect + group history hooks', () => {
  const patchReactions = reactionsPatch.patchWhatsAppReactionsSource ?? reactionsPatch.patch;
  assert.equal(typeof patchReactions, 'function', 'patch-whatsapp-reactions.mjs must export patch function');
  const marker = reactionsPatch.MARKER ?? 'saul-whatsapp-reactions-v1';

  const sampleMonitor = [
    'function skipGroupMessageAndStoreHistory(params, verboseMessage, body) {',
    '\tparams.logVerbose(verboseMessage);',
    '\trecordPendingGroupHistoryEntry({',
    '\t\tmsg: params.msg,',
    '\t\tbody,',
    '\t\tgroupHistories: params.groupHistories,',
    '\t\tgroupHistoryKey: params.groupHistoryKey,',
    '\t\tgroupHistoryLimit: params.groupHistoryLimit',
    '\t});',
    '\treturn { shouldProcess: false };',
    '}',
    '\t\t\tif (update.connection === "close") {',
    '\t\t\t\tcloseListener();',
    '\t\t\t}',
  ].join('\n');

  const patched = patchReactions(sampleMonitor);
  assert.ok(patched.includes(marker));
  assert.ok(patched.includes('__saulReactionBoundaryV1?.onDisconnect?.()'));
  assert.ok(patched.includes('saulReactionBoundary.onGroupHistoryEntry('));
  assert.equal(patchReactions(patched), patched);
  assert.throws(() => patchReactions('function unrelated() {}'), /anchor_drift/);
});

test('whatsapp-plan forwards reaction adapter, quotedTarget, and recentTargets and degrades safely without sendReactionWhatsApp', async () => {
  const src = await readFile(new URL('./whatsapp-plan.js', import.meta.url), 'utf8');
  const capturedPorts = [];
  const prevBoundary = globalThis.__saulDeliveryBoundaryV1;
  globalThis.__saulDeliveryBoundaryV1 = {
    version: 1,
    createWhatsAppPlan(port) {
      capturedPorts.push(port);
      return {
        dispatcherOptions: {},
        delivery: {},
        replyOptions: {},
        finalize: () => true,
      };
    },
  };

  const makeCreatePlan = (sendReactionImpl) => {
    const factory = new Function(
      'buildQuotedMessageOptions',
      'listWhatsAppSendResultMessageIds',
      'markdownToWhatsAppChunks',
      'resolveTextChunkLimit',
      'resolveMarkdownTableMode$1',
      'resolveChunkMode',
      'prepareWhatsAppOutboundMedia',
      'startSaulVoiceReplyLease',
      'startSaulWhatsAppTypingIndicator',
      'closeSaulVoiceReplyLeaseForTurn',
      'sendReactionWhatsApp',
      `${src}\nreturn createWhatsAppReplyPlan;`,
    );
    return factory(
      () => ({}),
      () => ['id-1'],
      (text) => [text],
      () => 4000,
      () => 'bullets',
      () => 'length',
      async (m) => ({ buffer: m.buffer, mimetype: m.contentType }),
      () => ({}),
      () => () => {},
      () => {},
      sendReactionImpl,
    );
  };

  try {
    const sentReactions = [];
    const createWithReact = makeCreatePlan(async (...args) => {
      sentReactions.push(args);
    });
    const groupHistories = new Map([
      [
        'group-1@g.us',
        [
          { id: 'h-1', sender: 'Alice', body: 'hi', senderJid: '15551110001@s.whatsapp.net' },
          { id: 'h-2', sender: 'Bob', body: 'yo', senderJid: '15552220002@s.whatsapp.net' },
        ],
      ],
    ]);
    createWithReact({
      cfg: {},
      route: { sessionKey: 'agent:main:whatsapp:group:group-1@g.us', accountId: 'default' },
      transport: {
        chatJid: '120363000000000001@g.us',
        senderJid: '15553330003@s.whatsapp.net',
        conversationKind: 'group',
        reply: async () => ({ providerAccepted: true }),
        sendMedia: async () => ({ providerAccepted: true }),
      },
      inbound: {
        event: { id: 'cur-1' },
        conversation: { id: 'group-1@g.us', kind: 'group' },
        supplemental: { quote: { id: 'h-1', body: 'hi' } },
      },
      groupHistories,
      groupHistoryKey: 'group-1@g.us',
      replyPipeline: {},
    });

    const grpPort = capturedPorts[0];
    assert.equal(grpPort.conversationKind, 'group');
    assert.equal(typeof grpPort.sendReaction, 'function');
    assert.equal(grpPort.quotedTarget?.messageId, 'h-1');
    assert.ok(Array.isArray(grpPort.recentTargets) && grpPort.recentTargets.length === 2);
    await grpPort.sendReaction({
      messageId: 'h-2',
      emoji: '😂',
      fromMe: false,
      participant: '15552220002@s.whatsapp.net',
    });
    assert.equal(sentReactions.length, 1);
    assert.equal(sentReactions[0][0], '120363000000000001@g.us');
    assert.equal(sentReactions[0][1], 'h-2');
    assert.equal(sentReactions[0][2], '😂');

    // Legacy sandbox without sendReactionWhatsApp degrades cleanly to no-op
    const createNoReact = makeCreatePlan(undefined);
    createNoReact({
      cfg: {},
      route: { sessionKey: 'agent:main:whatsapp:direct:+15055034455', accountId: 'default' },
      transport: {
        chatJid: '15055034455@s.whatsapp.net',
        senderJid: '15055034455@s.whatsapp.net',
        reply: async () => ({ providerAccepted: true }),
        sendMedia: async () => ({ providerAccepted: true }),
      },
      inbound: { event: { id: 'dm-1' } },
      replyPipeline: {},
    });
    await assert.doesNotReject(() =>
      capturedPorts[1].sendReaction({ messageId: 'dm-1', emoji: '🤔' }),
    );
  } finally {
    globalThis.__saulDeliveryBoundaryV1 = prevBoundary;
  }
});
