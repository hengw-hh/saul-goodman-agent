#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname,join } from 'node:path';
const here=dirname(fileURLToPath(import.meta.url));
const mainCandidates=['/usr/local/lib/node_modules/9router/app/custom-server.js','/app/custom-server.js'];
const mainPath=mainCandidates.find(existsSync);
if(!mainPath){console.error('saul 9router fatal: custom-server.js not found');process.exit(1);}
const main=spawn(process.execPath,[mainPath],{stdio:'inherit',env:process.env});
const children=[main];let stopping=false;
function stop(signal){if(stopping)return;stopping=true;for(const child of children)if(child.exitCode===null)child.kill(signal);}
process.on('SIGTERM',()=>stop('SIGTERM'));process.on('SIGINT',()=>stop('SIGINT'));
main.on('error',e=>{console.error(`saul 9router fatal: main spawn failed (${e.code||'error'})`);process.exitCode=1;stop('SIGTERM');});
main.on('exit',(code,signal)=>{if(!stopping){stopping=true;for(const c of children)if(c!==main&&c.exitCode===null)c.kill('SIGTERM');process.exitCode=code??(signal?1:0);}});
function hasSecret(name){return Array.isArray(name)?name.some(hasSecret):Boolean(process.env[name]||process.env[`${name}_FILE`]);}
function startOptional(label,enabled,keyNames,script){if(process.env[enabled]!=='1')return;if(!keyNames.every(hasSecret)){console.warn(`saul ${label} bridge disabled: required secret environment missing`);return;}const child=spawn(process.execPath,[join(here,script)],{stdio:'inherit',env:{...process.env,NODE_USE_ENV_PROXY:'1'}});children.push(child);child.on('error',e=>console.warn(`saul ${label} bridge spawn warning code=${e.code||'error'}`));child.on('exit',(code,signal)=>{if(!stopping)console.warn(`saul ${label} bridge exited code=${code??'signal'}`);});}
startOptional('asr','SAUL_ASR_BRIDGE_ENABLED',['SAUL_ASR_BRIDGE_KEY','SAUL_DASHSCOPE_API_KEY'],'asr-bridge.mjs');
startOptional('tts','SAUL_TTS_BRIDGE_ENABLED',['SAUL_TTS_BRIDGE_KEY','SAUL_FISH_AUDIO_API_KEY',['SAUL_TTS_FISH_VOICE_ID','SAUL_TTS_VOICE_ID']],'tts-bridge.mjs');
