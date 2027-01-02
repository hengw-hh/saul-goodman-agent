import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { MARKER as STT,patchSttMultipartSource } from './patch-stt-multipart-body.mjs';
import { MARKER as FISH,patchSource as patchFish } from './patch-fish-audio-opus.mjs';
import { MARKER as STYLE,patchSource as patchStyle } from './patch-selfhosted-tts-style.mjs';
import {
  assertHardenedRouterEnv,
  checkNineRouterHealth,
  createBridgeSupervisor,
  redactRouterLog,
} from './start-9router.mjs';
const sttStart='async function w(a,b,c,d,e){let f=new z;for(let a of(f.append("file",b,b.name||"audio.wav"),f.append("model",c),["language","prompt","response_format","temperature"])){let b=e.get(a);null!=b&&""!==b&&f.append(a,b)}let g=await fetch(a.baseUrl,{method:"POST",headers:l(a,d),body:f});';
const sttDocker='default:return await async function(a,b,c,d,e){let f=new r;for(let a of(f.append("file",b,b.name||"audio.wav"),f.append("model",c),["language","prompt","response_format","temperature"])){let b=e.get(a);null!=b&&""!==b&&f.append(a,b)}let g=await fetch(a.baseUrl,{method:"POST",headers:l(a,d),body:f});';
const fish='"fish-audio":async function({baseUrl:a,apiKey:b,text:c,modelId:d,voiceId:e}){let f=await fetch(a,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${b}`,model:d||"s2.1-pro-free"},body:JSON.stringify({text:c,format:"mp3",...e?{reference_id:e}:{}})});return f.ok||await i(f),h(f,"mp3")} async function ak(a,b,d,e,f){return i({baseUrl:h.baseUrl,apiKey:k,text:b,modelId:n,voiceId:o})} "Content-Type":`audio/${b}` async function an({provider:a,model:b,input:c,credentials:d,responseFormat:g="mp3",language:h,style:i,options:j}){let l=await ak(a,c.trim(),b,d,j);';
const fishDocker='"fish-audio":async function({baseUrl:a,apiKey:b,text:c,modelId:d,voiceId:e}){let f=await fetch(a,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${b}`,model:d||"s2.1-pro-free"},body:JSON.stringify({text:c,format:"mp3",...e?{reference_id:e}:{}})});return f.ok||await i(f),h(f,"mp3")} "Content-Type":`audio/${b}` async function ae({provider:a,model:b,input:d,credentials:g,responseFormat:h="mp3",language:i,style:k,options:l}){let n=await async function(a,b,d,e,f){return i({baseUrl:h.baseUrl,apiKey:k,text:b,modelId:o,voiceId:p})}(a,d.trim(),b,g,l);';
const style='"selfhosted-tts" async synthesize(a,b,c,e="mp3"){return fetch({input:a,response_format:e})}';
test('all pinned 0.6.1 patches are idempotent and use Saul markers (CLI + Docker bundles)',()=>{const a=patchSttMultipartSource(sttStart),ad=patchSttMultipartSource(sttDocker),b=patchFish(fish),bd=patchFish(fishDocker),c=patchStyle(style);assert.ok(a.includes(STT));assert.equal(patchSttMultipartSource(a),a);assert.ok(ad.includes(STT));assert.equal(patchSttMultipartSource(ad),ad);assert.ok(b.includes(FISH));assert.equal(patchFish(b),b);assert.ok(bd.includes(FISH)&&bd.includes('responseFormat:h="opus"')&&bd.includes('responseFormat:q'));assert.equal(patchFish(bd),bd);assert.ok(c.includes(STYLE));assert.equal(patchStyle(c),c);});
test('all patch functions fail closed on source drift',()=>{assert.throws(()=>patchSttMultipartSource(sttStart.replace('body:f','body:x')),/anchor_drift/);assert.throws(()=>patchFish(fish.replace('format:"mp3"','format:"wav"')),/anchor_drift/);assert.throws(()=>patchStyle(style.replace('response_format:e','response_format:x')),/body_anchor_drift/);});


test('start-9router redacts Google/OpenAI/Bearer/query credentials and rejects weak or open auth configs', () => {
  const sample = [
    'Authorization: Bearer super-secret-token-12345',
    'x-goog-api-key: google-header-secret-9999',
    'url=https://generativelanguage.googleapis.com/v1beta/models?key=leakedQueryKey999',
    `aiza=${'AIza'}${'0123456789abcdef0123456789abcdef123'}`,
    `aq=${'AQ.'}${'0123456789abcdef0123456789abcdef'}`,
    `sk=${'sk-'}${'0123456789abcdef0123456789'}`,
  ].join('\n');
  const scrubbed = redactRouterLog(sample);
  assert.doesNotMatch(scrubbed, /super-secret-token|google-header-secret|leakedQueryKey999|0123456789abcdef/);
  assert.match(scrubbed, /Bearer \[REDACTED\]/);
  assert.match(scrubbed, /x-goog-api-key: \[REDACTED\]/);
  assert.match(scrubbed, /\?key=\[REDACTED\]/);
  assert.match(scrubbed, /AIza\[REDACTED\]/);
  assert.match(scrubbed, /AQ\.\[REDACTED\]/);
  assert.match(scrubbed, /sk-\[REDACTED\]/);

  assert.throws(() => assertHardenedRouterEnv({ INITIAL_PASSWORD: '123456', REQUIRE_API_KEY: 'true' }), /weak_9router_initial_password/);
  assert.throws(() => assertHardenedRouterEnv({ INITIAL_PASSWORD: 'strong-random-password-64hex', REQUIRE_API_KEY: 'false' }), /require_api_key_must_be_true/);
  assert.doesNotThrow(() => assertHardenedRouterEnv({ INITIAL_PASSWORD: 'strong-random-password-64hex', REQUIRE_API_KEY: 'true' }));
});

test('P1-3: bridge supervisor restarts with exponential backoff (capped at 30s), triggers fatal on rapid crash loop, and cleans up on stop', () => {
  const makeFakeChild = () => {
    const emitter = new EventEmitter();
    emitter.exitCode = null;
    emitter.killedWith = null;
    emitter.kill = (sig) => {
      emitter.killedWith = sig;
      emitter.exitCode = 0;
    };
    return emitter;
  };

  // 1. Exponential backoff 1s -> 2s -> 4s -> 8s -> 16s -> 30s (capped), then rapid crash limit triggers onFatal
  let now = 1_000_000;
  const scheduled = [];
  const children = [];
  const fatals = [];
  const noopLog = { warn() {}, error() {}, info() {} };

  const sup = createBridgeSupervisor({
    label: 'rerank',
    initialBackoffMs: 1000,
    maxBackoffMs: 30_000,
    maxRapidCrashes: 7,
    crashWindowMs: 120_000,
    stableResetMs: 60_000,
    nowMs: () => now,
    logger: noopLog,
    setTimer: (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      scheduled.push(handle);
      return handle;
    },
    clearTimer: (handle) => {
      if (handle) handle.cleared = true;
    },
    onFatal: (reason) => fatals.push(reason),
    spawnChild: () => {
      const c = makeFakeChild();
      children.push(c);
      return c;
    },
  });

  sup.start();
  assert.equal(children.length, 1);

  const expectedDelays = [1000, 2000, 4000, 8000, 16000, 30000];
  for (let i = 0; i < expectedDelays.length; i += 1) {
    now += 500;
    const child = children[children.length - 1];
    child.exitCode = 1;
    child.emit('exit', 1, null);
    assert.equal(scheduled.length, i + 1);
    assert.equal(scheduled[i].ms, expectedDelays[i]);
    assert.equal(fatals.length, 0);
    now += scheduled[i].ms;
    scheduled[i].fn();
    assert.equal(children.length, i + 2);
  }

  // 7th rapid crash exceeds maxRapidCrashes -> triggers fatal callback and stops restarting
  now += 500;
  const last = children[children.length - 1];
  last.exitCode = 1;
  last.emit('exit', 1, null);
  assert.deepEqual(fatals, ['rerank_crash_loop_exceeded']);
  assert.equal(sup.getState().stopping, true);
  assert.equal(sup.getState().hasPendingRestart, false);

  // 2. Graceful stop kills active child AND cancels pending restart timers without respawning
  const stopChildren = [];
  const stopTimers = [];
  const sup2 = createBridgeSupervisor({
    label: 'tts',
    nowMs: () => now,
    logger: noopLog,
    setTimer: (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      stopTimers.push(handle);
      return handle;
    },
    clearTimer: (handle) => {
      if (handle) handle.cleared = true;
    },
    spawnChild: () => {
      const c = makeFakeChild();
      stopChildren.push(c);
      return c;
    },
  });
  sup2.start();
  assert.equal(stopChildren.length, 1);
  // Active child exits -> schedules restart timer
  stopChildren[0].exitCode = 1;
  stopChildren[0].emit('exit', 1, null);
  assert.equal(stopTimers.length, 1);
  assert.equal(stopTimers[0].cleared, false);
  // Stop cancels pending timer cleanly
  sup2.stop('SIGTERM');
  assert.equal(stopTimers[0].cleared, true);
  stopTimers[0].fn();
  assert.equal(stopChildren.length, 1, 'stopped supervisor must never respawn after stop()');

  // Stopping while child is still alive sends SIGTERM to child
  const aliveChildren = [];
  const sup3 = createBridgeSupervisor({
    label: 'asr',
    logger: noopLog,
    spawnChild: () => {
      const c = makeFakeChild();
      aliveChildren.push(c);
      return c;
    },
  });
  sup3.start();
  sup3.stop('SIGINT');
  assert.equal(aliveChildren[0].killedWith, 'SIGINT');
});

test('P1-3: checkNineRouterHealth checks main + enabled bridges only and ignores disabled or unconfigured bridges', async () => {
  const seenUrls = [];
  const healthyFetch = async (url) => {
    seenUrls.push(String(url));
    return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
  };

  // Only main enabled (all bridges disabled) -> checks only /api/health
  const r1 = await checkNineRouterHealth({
    env: { PORT: '20128', SAUL_ASR_BRIDGE_ENABLED: '0', SAUL_TTS_BRIDGE_ENABLED: '0', SAUL_RERANK_BRIDGE_ENABLED: '0' },
    fetchImpl: healthyFetch,
  });
  assert.equal(r1.ok, true);
  assert.deepEqual(seenUrls, ['http://127.0.0.1:20128/api/health']);

  // ASR + Rerank enabled with secrets, TTS enabled WITHOUT secret -> checks main + ASR + Rerank only
  seenUrls.length = 0;
  const r2 = await checkNineRouterHealth({
    env: {
      PORT: '20128',
      SAUL_ASR_BRIDGE_ENABLED: '1',
      SAUL_ASR_BRIDGE_KEY: 'k1',
      SAUL_DASHSCOPE_API_KEY: 'k2',
      SAUL_RERANK_BRIDGE_ENABLED: '1',
      SAUL_RERANK_BRIDGE_KEY: 'k3',
      SAUL_RERANK_BRIDGE_PORT: '20131',
      SAUL_TTS_BRIDGE_ENABLED: '1',
      // missing SAUL_TTS_BRIDGE_KEY / fish secrets -> bridge not started, must not false-fail
    },
    fetchImpl: healthyFetch,
  });
  assert.equal(r2.ok, true);
  assert.deepEqual(seenUrls, [
    'http://127.0.0.1:20128/api/health',
    'http://127.0.0.1:20129/healthz',
    'http://127.0.0.1:20131/healthz',
  ]);

  // Enabled rerank bridge returning 503 fails container healthcheck
  const r3 = await checkNineRouterHealth({
    env: {
      PORT: '20128',
      SAUL_RERANK_BRIDGE_ENABLED: '1',
      SAUL_RERANK_BRIDGE_KEY: 'k3',
      SAUL_DASHSCOPE_API_KEY: 'k2',
    },
    fetchImpl: async (url) => new Response('fail', { status: String(url).includes(':20131') ? 503 : 200 }),
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.checks.find((c) => c.name === 'rerank-bridge')?.ok, false);
});
