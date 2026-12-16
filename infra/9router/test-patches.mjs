import test from 'node:test';
import assert from 'node:assert/strict';
import { MARKER as STT,patchSttMultipartSource } from './patch-stt-multipart-body.mjs';
import { MARKER as FISH,patchSource as patchFish } from './patch-fish-audio-opus.mjs';
import { MARKER as STYLE,patchSource as patchStyle } from './patch-selfhosted-tts-style.mjs';
import { assertHardenedRouterEnv, redactRouterLog } from './start-9router.mjs';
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
