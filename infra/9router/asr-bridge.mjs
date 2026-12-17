#!/usr/bin/env node
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

export const MAX_BODY = 7 * 1024 * 1024;
export const MAX_WAV = 6 * 1024 * 1024;
export const TIMEOUT_MS = 80_000;
export const CACHE_TTL_MS = 5 * 60_000;
export const CACHE_MAX = 128;
const DEFAULT_MODEL = 'qwen-audio-3.0-asr-flash';
const DASH_SCOPE_PATH = '/api/v1/services/aigc/multimodal-generation/generation';

function response(status, type, extra = {}) { return { status, body: type ? { error: { type, message: type, ...extra } } : extra }; }
function readBounded(req, limit) { return new Promise((resolve, reject) => { const chunks = []; let n = 0; req.on('data', c => { n += c.length; if (n > limit) { reject(Error('too_large')); req.destroy(); } else chunks.push(c); }); req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject); }); }
function keyDigest(value) { return createHash('sha256').update(String(value || '')).digest(); }
function authorized(header, key) { const actual = keyDigest(header || ''); const expected = keyDigest(`Bearer ${key || ''}`); return Boolean(key) && timingSafeEqual(actual, expected); }
function readKey(name) { const value = process.env[name] || (process.env[`${name}_FILE`] ? readFileSync(process.env[`${name}_FILE`], 'utf8').trim() : ''); return value; }
function buckets(size, duration = NaN) { return { sizeBucket: size <= (1<<20) ? '<=1MiB' : size <= (3<<20) ? '1-3MiB' : size <= (6<<20) ? '3-6MiB' : '>6MiB', durationBucket: !Number.isFinite(duration) ? 'unknown' : duration <= 15 ? '<=15s' : duration <= 60 ? '15-60s' : duration <= 180 ? '60-180s' : '>180s' }; }
function isWav16kMonoPcm(b) { return b.length >= 44 && b.toString('ascii',0,4)==='RIFF' && b.toString('ascii',8,12)==='WAVE' && b.toString('ascii',12,16)==='fmt ' && b.readUInt16LE(20)===1 && b.readUInt16LE(22)===1 && b.readUInt32LE(24)===16000 && b.readUInt16LE(34)===16; }
export function convertToWav(audio) { return new Promise((resolve,reject) => { const p=spawn('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-i','pipe:0','-ac','1','-ar','16000','-c:a','pcm_s16le','-f','wav','pipe:1'],{stdio:['pipe','pipe','ignore']}); const parts=[]; let size=0; const timer=setTimeout(()=>p.kill('SIGKILL'),30_000); p.stdout.on('data',c=>{size+=c.length;if(size>MAX_WAV)p.kill('SIGKILL');else parts.push(c)});p.on('error',e=>{clearTimeout(timer);reject(e)});p.on('close',code=>{clearTimeout(timer);if(code||size<44||size>MAX_WAV)reject(Error('convert_failed'));else resolve(Buffer.concat(parts))});p.stdin.on('error',()=>{});p.stdin.end(audio); }); }
function transcript(data) { const o=data?.output?.output ?? data?.output ?? data; const t=o?.text ?? o?.sentence?.text; return typeof t==='string'&&t.trim()?t.trim():null; }
function hostAllowed(host) { return host==='dashscope.aliyuncs.com' || host==='maas.qianwenaiapi.com' || (host.endsWith('.maas.aliyuncs.com') && host.length > '.maas.aliyuncs.com'.length); }
function latencySummary(samples) {
  if (!samples.length) return { p50: 0, p95: 0, max: 0, sampleCount: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
  return { p50: pick(50), p95: pick(95), max: sorted[sorted.length - 1], sampleCount: sorted.length };
}

export function createAsrServer({ bridgeKey, upstreamKey, upstreamUrl=`https://dashscope.aliyuncs.com${DASH_SCOPE_PATH}`, model=process.env.SAUL_ASR_MODEL||DEFAULT_MODEL, fetchFn=fetch, convert=convertToWav, nowFn=()=>Date.now(), log=console.info }={}) {
  const endpoint=new URL(upstreamUrl); if(endpoint.protocol!=='https:'||!hostAllowed(endpoint.hostname)||endpoint.pathname!==DASH_SCOPE_PATH) throw Error('invalid_asr_endpoint');
  const cache=new Map(), inFlight=new Map();
  const latencies=[];
  const stats={ requestsTotal:0, okTotal:0, errorTotal:0, cacheHits:0, cacheMisses:0, cacheCoalesced:0, errorBuckets:{} };
  const recordMetric=(status, outcome, cacheState, ms)=>{
    stats.requestsTotal++;
    if (status===200) stats.okTotal++;
    else { stats.errorTotal++; const bucket=String(outcome||'error'); stats.errorBuckets[bucket]=(stats.errorBuckets[bucket]||0)+1; }
    if (cacheState==='hit') stats.cacheHits++;
    else if (cacheState==='miss') stats.cacheMisses++;
    else if (cacheState==='coalesced') stats.cacheCoalesced++;
    latencies.push(Math.max(0, ms));
    if (latencies.length>256) latencies.shift();
  };
  return createServer(async(req,res)=>{
    const started=Date.now(); let hash='none', sizeBucket='unknown', durationBucket='unknown', cacheState='none', outcome='error';
    const send=(status,body)=>{ outcome=status===200?'ok':body?.error?.type||'error'; const ms=Date.now()-started; const b=Buffer.from(JSON.stringify(body));res.writeHead(status,{'content-type':'application/json','content-length':b.length});res.end(b);if(req.url!='/healthz'){ recordMetric(status, outcome, cacheState, ms); log(JSON.stringify({request:hash,sizeBucket,durationBucket,cacheState,outcome,ms})); } };
    if(req.method==='GET'&&req.url==='/healthz'){ const cacheLookups=stats.cacheHits+stats.cacheMisses+stats.cacheCoalesced; return send(200,{status:'ready',model,cacheSize:cache.size,metrics:{...stats,cacheHitRate:cacheLookups>0?Number(((stats.cacheHits+stats.cacheCoalesced)/cacheLookups).toFixed(4)):0,latencyMs:latencySummary(latencies)}}); }
    if(req.method!=='POST'||req.url!=='/v1/audio/transcriptions')return send(404,response(404,'not_found').body);
    if(!authorized(req.headers.authorization,bridgeKey))return send(401,response(401,'unauthorized').body);
    const ct=req.headers['content-type']||'',len=Number(req.headers['content-length']);
    if(!ct.toLowerCase().startsWith('multipart/form-data;')||!Number.isInteger(len)||len<1||len>MAX_BODY)return send(413,response(413,'payload_too_large').body);
    let file,audio;
    try { const raw=await readBounded(req,MAX_BODY);const form=await new Request('http://localhost',{method:'POST',headers:{'content-type':ct},body:raw}).formData();if(![model,'saul-asr'].includes(form.get('model')))return send(400,response(400,'unknown_model').body);file=form.get('file');if(!file||typeof file.arrayBuffer!=='function'||file.size<44||file.size>MAX_BODY)return send(415,response(415,'unsupported_audio').body);if(!/^audio\/(wav|x-wav|mpeg|mp3|ogg|opus|webm|mp4|aac|flac)(;|$)/i.test(file.type||''))return send(415,response(415,'unsupported_audio').body);audio=Buffer.from(await file.arrayBuffer());} catch {return send(415,response(415,'unsupported_audio').body);}
    sizeBucket=buckets(audio.length).sizeBucket;const id=createHash('sha256').update(model).update(audio).digest('hex');hash=id.slice(0,12);
    const hit=cache.get(id);if(hit&&nowFn()-hit.at<CACHE_TTL_MS){cacheState='hit';return send(200,{text:hit.text});}if(hit)cache.delete(id);
    if(inFlight.has(id)){cacheState='coalesced';const out=await inFlight.get(id);durationBucket=out.durationBucket||'unknown';return send(out.status,out.body);}
    if(inFlight.size>=8)return send(503,response(503,'provider_unavailable').body);
    cacheState='miss';const task=(async()=>{let wav;try{wav=isWav16kMonoPcm(audio)?audio:await convert(audio);}catch{return {status:415,body:response(415,'unsupported_audio').body};}if(!Buffer.isBuffer(wav)||wav.length<44||wav.length>MAX_WAV)return {status:415,body:response(415,'unsupported_audio').body};const duration=wav.length/32000;const db=buckets(wav.length,duration).durationBucket;try{const r=await fetchFn(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(TIMEOUT_MS),headers:{authorization:`Bearer ${upstreamKey}`,'content-type':'application/json','X-DashScope-SSE':'disable'},body:JSON.stringify({model,input:{messages:[{role:'user',content:[{type:'input_audio',input_audio:{data:`data:audio/wav;base64,${wav.toString('base64')}`}}]}]},parameters:{format:'wav',sample_rate:'16000'}})});if(!r.ok)return {status:r.status===401||r.status===403?502:r.status===429||r.status>=500?503:502,body:response(502,'provider_unavailable').body,durationBucket:db};const payload=await r.json(),text=transcript(payload);return text?{status:200,body:{text},durationBucket:db}:{status:502,body:response(502,'transcription_failed').body,durationBucket:db};}catch(e){return {status:e?.name==='TimeoutError'||e?.name==='AbortError'?504:503,body:response(503,e?.name==='TimeoutError'||e?.name==='AbortError'?'timeout':'provider_unavailable').body,durationBucket:db};}})();inFlight.set(id,task);try{const out=await task;durationBucket=out.durationBucket||'unknown';if(out.status===200){cache.set(id,{text:out.body.text,at:nowFn()});while(cache.size>CACHE_MAX)cache.delete(cache.keys().next().value);}return send(out.status,out.body);}finally{inFlight.delete(id);}
  });
}

if(import.meta.url===new URL(process.argv[1],`file://${process.cwd()}/`).href){const port=Number(process.env.SAUL_ASR_BRIDGE_PORT||20129);try{const server=createAsrServer({bridgeKey:readKey('SAUL_ASR_BRIDGE_KEY'),upstreamKey:readKey('SAUL_DASHSCOPE_API_KEY'),model:process.env.SAUL_ASR_MODEL||DEFAULT_MODEL});server.listen(port,'127.0.0.1',()=>console.info(`saul asr bridge listening port=${port}`));}catch(e){console.error(`saul asr bridge unavailable reason=${e.message}`);process.exitCode=1;}}
