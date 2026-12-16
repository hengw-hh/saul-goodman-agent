#!/usr/bin/env node
import { chmod,readdir,readFile,stat,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
export const MARKER='saul-9router-fish-audio-opus-v1';
const VERSION='0.6.1',SIGNATURE='"fish-audio":async function(';
function once(src,before,after,code){if(src.split(before).length-1!==1)throw Error(code);return src.replace(before,after);}
export function patchSource(source){
 if(source.includes(MARKER))return source;
 if(!source.includes(SIGNATURE))throw Error('fish_audio_handler_anchor_missing');
 let r=once(source,'"fish-audio":async function({baseUrl:a,apiKey:b,text:c,modelId:d,voiceId:e}){let f=await fetch(a,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${b}`,model:d||"s2.1-pro-free"},body:JSON.stringify({text:c,format:"mp3",...e?{reference_id:e}:{}})});return f.ok||await i(f),h(f,"mp3")}', '"fish-audio":async function({baseUrl:a,apiKey:b,text:c,modelId:d,voiceId:e,responseFormat:g}){let r=["mp3","wav","opus","pcm"].includes(g)?g:"opus",f=await fetch(a,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${b}`,model:d||"s3-pro-free"},body:JSON.stringify({text:c,format:r,..."opus"===r?{opus_bitrate:64000}:{},...e?{reference_id:e}:{}})});return f.ok||await i(f),h(f,r)}','fish_audio_body_anchor_drift');
 r=once(r,'"Content-Type":`audio/${b}`','"Content-Type":"opus"===b?"audio/ogg":`audio/${b}`','tts_content_type_anchor_drift');
 if(r.includes('async function ae({provider:a,model:b,input:d,credentials:g,responseFormat:h="mp3",language:i,style:k,options:l}){')){
  r=once(r,'async function ae({provider:a,model:b,input:d,credentials:g,responseFormat:h="mp3",language:i,style:k,options:l}){','async function ae({provider:a,model:b,input:d,credentials:g,responseFormat:h="opus",language:i,style:k,options:l}){','tts_dispatch_default_format_drift');
  r=once(r,'let n=await async function(a,b,d,e,f){','let n=await async function(a,b,d,e,f,q){','tts_via_config_signature_drift');
  r=once(r,'return i({baseUrl:h.baseUrl,apiKey:k,text:b,modelId:o,voiceId:p})}(a,d.trim(),b,g,l);','return i({baseUrl:h.baseUrl,apiKey:k,text:b,modelId:o,voiceId:p,responseFormat:q})}(a,d.trim(),b,g,l,h);','tts_via_config_call_drift');
 }else{
  r=once(r,'async function ak(a,b,d,e,f){','async function ak(a,b,d,e,f,p){','tts_via_config_signature_drift');
  r=once(r,'return i({baseUrl:h.baseUrl,apiKey:k,text:b,modelId:n,voiceId:o})}','return i({baseUrl:h.baseUrl,apiKey:k,text:b,modelId:n,voiceId:o,responseFormat:p})}','tts_via_config_call_drift');
  r=once(r,'async function an({provider:a,model:b,input:c,credentials:d,responseFormat:g="mp3",language:h,style:i,options:j}){','async function an({provider:a,model:b,input:c,credentials:d,responseFormat:g="opus",language:h,style:i,options:j}){','tts_dispatch_default_format_drift');
  r=once(r,'let l=await ak(a,c.trim(),b,d,j);','let l=await ak(a,c.trim(),b,d,j,g);','tts_dispatch_call_drift');
 }
 return `/* ${MARKER} package=${VERSION} */\n${r}`;
}
async function walk(d){let out=[];for(const e of await readdir(d,{withFileTypes:true})){if(e.name==='node_modules')continue;const p=join(d,e.name);if(e.isDirectory())out.push(...await walk(p));else if(e.isFile()&&p.endsWith('.js'))out.push(p);}return out;}
export async function install(root){const pkg=JSON.parse(await readFile(join(root,'package.json'),'utf8'));if(pkg.version!==VERSION)throw Error(`9router_version_mismatch:${pkg.version}`);const candidates=[];for(const p of await walk(root)){const s=await readFile(p,'utf8');if(s.includes(MARKER))return p;if(s.includes(SIGNATURE)&&(s.includes('async function ak(a,b,d,e,f){')||s.includes('async function ae({provider:a,model:b,input:d,credentials:g,responseFormat:h="mp3"')))candidates.push([p,s]);}if(candidates.length!==1)throw Error(`fish_audio_bundle_count:${candidates.length}`);const [p,s]=candidates[0],patched=patchSource(s),mode=(await stat(p)).mode&0o777;await writeFile(p,patched);await chmod(p,mode);return p;}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href){const root=process.argv[process.argv.indexOf('--root')+1];if(!root)throw Error('usage: patch-fish-audio-opus.mjs --root PATH');console.log(`SAUL_FISH_OPUS=patched:${await install(root)}`);}
