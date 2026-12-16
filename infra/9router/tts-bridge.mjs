#!/usr/bin/env node
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CLOUD_MODELS=Object.freeze(['fish-audio/s3-pro-free','fish-audio/s3-pro']);
export const CLOUD_GAIN_DB=-3, CLOUD_CONCURRENCY=2, MAX_TTS_QUEUE=6;
export const CLOUD_BUDGET_MS=25_000, DEFAULT_DEADLINE_MS=65_000, MAX_TEXT=1200, MAX_BODY=8192, MAX_AUDIO=12*1024*1024;
export const FREE_CLOUD_COOLDOWN_MS=5*60_000, FREE_CLOUD_MAX_COOLDOWN_MS=15*60_000, FREE_CLOUD_FAILURE_THRESHOLD=2;
export const STYLES=new Set(['default','pitch','courtroom','sharp','witty','serious','empathetic']);
const HERE=dirname(fileURLToPath(import.meta.url));
function loadSaulStyleProfile(){
 const candidates=[process.env.SAUL_VOICE_STYLE_PATH,'/opt/saul/saul-voice-style.json',join(HERE,'..','..','knowledge-seed','saul-voice-style.json')].filter(Boolean);
 for(const p of candidates){if(existsSync(p)){try{return JSON.parse(readFileSync(p,'utf8'));}catch{}}}
 return null;
}
const STYLE_PROFILE=loadSaulStyleProfile();
const DEFAULT_PERSONA=STYLE_PROFILE?.cloudPersona||'索尔·古德曼（Jimmy McGill），中年男性律师兼天生推销员，嗓音略带沙哑磁性、咬字干脆、节奏轻快自然。';
const STYLE_PROMPTS={
 default:STYLE_PROFILE?.emotions?.default||'松弛老练、略带街头戏谑和游刃有余的自信；核心筹码加重，句尾干脆。',
 pitch:STYLE_PROFILE?.emotions?.pitch||'经典电视广告推销员模式（Better Call Saul!）：音量饱满、语调上扬有戏剧张力与节奏停顿。',
 courtroom:STYLE_PROFILE?.emotions?.courtroom||'法庭辩论与律协听证会模式：节奏步步紧逼、逻辑锋利，关键事实前放慢半拍制造压迫感。',
 sharp:STYLE_PROFILE?.emotions?.courtroom||'锋利直接、节奏紧凑、直击要点。',
 witty:STYLE_PROFILE?.emotions?.witty||'街头黑色幽默与调侃模式：语速轻快、带促狭笑意与反讽停顿。',
 serious:STYLE_PROFILE?.emotions?.serious||'卸下浮夸外壳的 Jimmy McGill 模式：语速放慢、声线压低沉稳、真实克制。',
 empathetic:STYLE_PROFILE?.emotions?.empathetic||'替小人物出气与安抚受委屈客户的模式：先温和稳住场子，再笃定护短。',
};
function styleInstruction(style){return `${DEFAULT_PERSONA}${STYLE_PROMPTS[style]||STYLE_PROMPTS.default}`;}
const MIME={opus:'audio/ogg',mp3:'audio/mpeg',wav:'audio/wav'};
const digest=s=>createHash('sha256').update(String(s||'')).digest();
const auth=(a,k)=>Boolean(k)&&timingSafeEqual(digest(a||''),digest(`Bearer ${k}`));
const failure=()=>({error:{type:'tts_unavailable',message:'tts_unavailable',fallback:'text_fallback'}});
function readKey(k){return process.env[k]||(process.env[`${k}_FILE`]?readFileSync(process.env[`${k}_FILE`],'utf8').trim():'');}
function readBody(req,limit){return new Promise((resolve,reject)=>{let n=0,chunks=[];req.on('data',c=>{n+=c.length;if(n>limit){reject(Error('large'));req.destroy();}else chunks.push(c);});req.on('end',()=>resolve(Buffer.concat(chunks)));req.on('error',reject);});}
function safeFormat(f){return ['opus','mp3','wav'].includes(f)?f:'opus';}
async function readAudio(response){if(!response.body)throw Error('audio_invalid');const reader=response.body.getReader(),parts=[];let size=0;for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_AUDIO){await reader.cancel();throw Error('audio_invalid');}parts.push(Buffer.from(value));}return Buffer.concat(parts,size);}

export function createFreeCloudCircuit({nowFn=()=>Date.now(),cooldownMs=FREE_CLOUD_COOLDOWN_MS,maxCooldownMs=FREE_CLOUD_MAX_COOLDOWN_MS,failureThreshold=FREE_CLOUD_FAILURE_THRESHOLD}={}){
 let failures=0,until=0,step=0,probe=false;
 function beginAttempt(model=CLOUD_MODELS[0]){if(model!==CLOUD_MODELS[0])return {allowed:true,isProbe:false};const now=nowFn();if(now<until||probe)return {allowed:false,isProbe:false};if(until>0){probe=true;return {allowed:true,isProbe:true};}return {allowed:true,isProbe:false};}
 function recordSuccess(model){if(model!==CLOUD_MODELS[0])return;failures=0;until=0;step=0;probe=false;}
 function recordFailure(model,{timedOut=false,isProbe=false}={}){if(model!==CLOUD_MODELS[0])return;if(isProbe)probe=false;failures++;if(timedOut||failures>=failureThreshold){until=nowFn()+Math.min(maxCooldownMs,cooldownMs*2**step);step++;}}
 function status(){return {open:nowFn()<until,cooldownRemainingMs:Math.max(0,until-nowFn()),consecutiveFailures:failures,cooldownStep:step,probeInFlight:probe};}
 return {beginAttempt,recordSuccess,recordFailure,releaseProbe(isProbe){if(isProbe)probe=false;},status};
}

function crcOgg(buf){let crc=0;for(const b of buf){crc=(crc^(b<<24))>>>0;for(let j=0;j<8;j++)crc=(crc&0x80000000)?((crc<<1)^0x04c11db7)>>>0:(crc<<1)>>>0;}return crc>>>0;}
export function applyOpusHeaderGain(audio,gainDb=CLOUD_GAIN_DB){if(!Buffer.isBuffer(audio)||audio.length<47||audio.toString('ascii',0,4)!=='OggS')return null;const segs=audio[26],header=27+segs;if(audio.length<header+19)return null;let len=0;for(let i=0;i<segs;i++)len+=audio[27+i];const end=header+len;if(end>audio.length||audio.toString('ascii',header,header+8)!=='OpusHead')return null;const out=Buffer.from(audio);out.writeInt16LE(Math.max(-32768,Math.min(32767,out.readInt16LE(header+16)+Math.round(gainDb*256))),header+16);out.writeUInt32LE(0,22);out.writeUInt32LE(crcOgg(out.subarray(0,end)),22);return out;}
export function stripInlineTags(text){return String(text).replace(/<\|[^|]*\|>/gu,'').replace(/\[[^\[\]\r\n]{1,40}\]/gu,'').replace(/[\[\]]/gu,'').replace(/[ \t]{2,}/gu,' ').trim();}
export async function convertAudio(audio,inputFormat,outputFormat,{spawnFn=spawn,deadline=Date.now()+CLOUD_BUDGET_MS,gainDb=CLOUD_GAIN_DB}={}){
 if(inputFormat==='opus'&&outputFormat==='opus'){const lossless=applyOpusHeaderGain(audio,gainDb);if(lossless)return lossless;}
 return new Promise((resolve,reject)=>{const args=['-hide_banner','-loglevel','error','-nostdin','-i','pipe:0'];if(gainDb)args.push('-af',`volume=${gainDb}dB`);if(outputFormat==='opus')args.push('-c:a','libopus','-b:a','64k','-f','ogg');else if(outputFormat==='mp3')args.push('-c:a','libmp3lame','-b:a','96k','-f','mp3');else args.push('-ar','24000','-f','wav');args.push('pipe:1');const p=spawnFn('ffmpeg',args,{stdio:['pipe','pipe','ignore']});let total=0,chunks=[];const timer=setTimeout(()=>{p.kill('SIGKILL');reject(Error('timeout'));},Math.max(1,deadline-Date.now()));p.stdout.on('data',c=>{total+=c.length;if(total<=MAX_AUDIO)chunks.push(c);});p.on('error',e=>{clearTimeout(timer);reject(e);});p.on('close',code=>{clearTimeout(timer);const b=Buffer.concat(chunks);const valid=outputFormat==='opus'?b.toString('ascii',0,4)==='OggS':outputFormat==='wav'?b.toString('ascii',0,4)==='RIFF':b.toString('ascii',0,3)==='ID3'||(b[0]===255&&(b[1]&224)===224);if(code||total>MAX_AUDIO||!valid)reject(Error('audio_invalid'));else resolve(b);});p.stdin.on('error',()=>{});p.stdin.end(audio);});
}

export function createTtsServer({bridgeKey,fishKey,voiceId=process.env.SAUL_TTS_FISH_VOICE_ID||process.env.SAUL_TTS_VOICE_ID,fishUrl='https://api.fish.audio/v1/tts',fetchFn=fetch,spawnFn=spawn,log=console.info,deadlineMs=DEFAULT_DEADLINE_MS,circuit=createFreeCloudCircuit()}={}){
 const url=new URL(fishUrl);if(url.protocol!=='https:'||!['api.fish.audio','fish.audio'].includes(url.hostname))throw Error('invalid_fish_endpoint');
 let active=0;const queue=[];
 async function acquire(){if(active<CLOUD_CONCURRENCY){active++;return ()=>{active--;queue.shift()?.();};}if(queue.length>=MAX_TTS_QUEUE)throw Error('busy');await new Promise((resolve,reject)=>{const t=setTimeout(()=>{const i=queue.indexOf(wake);if(i>=0)queue.splice(i,1);reject(Error('queue_timeout'));},deadlineMs);function wake(){clearTimeout(t);resolve();}queue.push(wake);});active++;return ()=>{active--;queue.shift()?.();};}
 return createServer(async(req,res)=>{const start=Date.now();let request='none';const send=(status,body,type='application/json',extraHeaders={})=>{const b=Buffer.isBuffer(body)?body:Buffer.from(JSON.stringify(body));res.writeHead(status,{'content-type':type,'content-length':b.length,...extraHeaders});res.end(b);if(req.url!='/healthz')log(JSON.stringify({request,outcome:status===200?'ok':'unavailable',ms:Date.now()-start}));};
  if(req.method==='GET'&&req.url==='/healthz')return send(200,{status:'ready',models:CLOUD_MODELS,circuit:circuit.status(),cloudConcurrency:CLOUD_CONCURRENCY,queueLimit:MAX_TTS_QUEUE});
  if(req.method!=='POST'||req.url!=='/v1/audio/speech')return send(404,{error:{type:'not_found',message:'not_found'}});
  if(!auth(req.headers.authorization,bridgeKey))return send(401,{error:{type:'unauthorized',message:'unauthorized'}});
  const length=Number(req.headers['content-length']||0);if(length>MAX_BODY||length<1)return send(413,{error:{type:'payload_too_large',message:'payload_too_large'}});
  let data;try{data=JSON.parse((await readBody(req,MAX_BODY)).toString('utf8'));}catch{return send(400,{error:{type:'invalid_request',message:'invalid_request'}});}
  if(![undefined,'saul-tts',...CLOUD_MODELS].includes(data.model)||typeof data.input!=='string'||!data.input.trim()||data.input.length>MAX_TEXT)return send(400,{error:{type:'invalid_request',message:'invalid_request'}});
  if((data.voice??'saul-v1')!=='saul-v1')return send(400,{error:{type:'invalid_request',message:'invalid_request'}});
  const style=data.style||'default',format=safeFormat(data.response_format);if(!STYLES.has(style))return send(400,{error:{type:'invalid_request',message:'invalid_request'}});
  request=createHash('sha256').update(data.input).digest('hex').slice(0,12);const text=data.stripInlineTags===false?data.input:stripInlineTags(data.input);if(!text)return send(400,{error:{type:'invalid_request',message:'invalid_request'}});
  if(!fishKey||!voiceId)return send(503,failure());
  const deadline=Date.now()+Math.min(deadlineMs,DEFAULT_DEADLINE_MS);let release;try{release=await acquire();}catch{return send(503,failure());}
  try{
   for(let i=0;i<CLOUD_MODELS.length;i++){const model=CLOUD_MODELS[i],attempt=circuit.beginAttempt(model);if(!attempt.allowed)continue;const remaining=Math.min(CLOUD_BUDGET_MS,deadline-Date.now());if(remaining<=0){circuit.releaseProbe(attempt.isProbe);break;}
    try{const fishModel=model.replace(/^fish-audio\//,'');const r=await fetchFn(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(remaining),headers:{authorization:`Bearer ${fishKey}`,'content-type':'application/json','model':fishModel,accept:'audio/ogg, audio/*'},body:JSON.stringify({text,reference_id:voiceId,format,...(format==='opus'?{opus_bitrate:64000}:{}),style:styleInstruction(style)})});if(!r.ok){circuit.recordFailure(model,{isProbe:attempt.isProbe});continue;}let audio=await readAudio(r);if(audio.length<32){circuit.recordFailure(model,{isProbe:attempt.isProbe});continue;}const type=(r.headers.get('content-type')||'').toLowerCase();const inFmt=type.includes('mpeg')||type.includes('mp3')?'mp3':type.includes('wav')?'wav':'opus';if(format==='opus'&&inFmt==='opus'){audio=applyOpusHeaderGain(audio,CLOUD_GAIN_DB)||await convertAudio(audio,inFmt,format,{spawnFn,deadline,gainDb:CLOUD_GAIN_DB});}else audio=await convertAudio(audio,inFmt,format,{spawnFn,deadline,gainDb:CLOUD_GAIN_DB});circuit.recordSuccess(model);return send(200,audio,MIME[format],{'x-saul-tts-provider':model});}catch(e){circuit.recordFailure(model,{timedOut:e?.name==='TimeoutError'||e?.name==='AbortError'||e?.message==='timeout',isProbe:attempt.isProbe});}
   }
   return send(503,failure());
  }finally{release?.();}
 });
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){const port=Number(process.env.SAUL_TTS_BRIDGE_PORT||20130);try{const server=createTtsServer({bridgeKey:readKey('SAUL_TTS_BRIDGE_KEY'),fishKey:readKey('SAUL_FISH_AUDIO_API_KEY'),voiceId:readKey('SAUL_TTS_FISH_VOICE_ID')||readKey('SAUL_TTS_VOICE_ID')});server.listen(port,'127.0.0.1',()=>console.info(`saul tts bridge listening port=${port}`));}catch(e){console.error(`saul tts bridge unavailable reason=${e.message}`);process.exitCode=1;}}
