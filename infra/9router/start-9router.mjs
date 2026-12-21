#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WEAK_PASSWORDS = new Set(['', '123456', 'password', 'admin', 'changeme', 'replace-via-init-saul']);

/** Scrub credentials from 9Router stdout/stderr before emitting to Docker logs. */
export function redactRouterLog(chunk) {
  let out = String(chunk ?? '');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/giu, 'Bearer [REDACTED]');
  out = out.replace(/(x-goog-api-key\s*[:=]\s*)[A-Za-z0-9._~+/=-]{8,}/giu, '$1[REDACTED]');
  out = out.replace(/([?&]key=)[^&\s"'<>]+/giu, '$1[REDACTED]');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{16,}/gu, 'AIza[REDACTED]');
  out = out.replace(/\bAQ\.[A-Za-z0-9._-]{16,}/gu, 'AQ.[REDACTED]');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}/gu, 'sk-[REDACTED]');
  return out;
}

/** Fail closed if 9Router is misconfigured with a weak admin password or open API mode. */
export function assertHardenedRouterEnv(env = process.env) {
  const pw = String(env.INITIAL_PASSWORD ?? '').trim();
  if (WEAK_PASSWORDS.has(pw.toLowerCase()) || pw.length < 12) {
    throw new Error('weak_9router_initial_password');
  }
  if (String(env.REQUIRE_API_KEY ?? '').toLowerCase() !== 'true') {
    throw new Error('require_api_key_must_be_true');
  }
}

function pipeRedacted(stream, target) {
  if (!stream) return;
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => target.write(redactRouterLog(chunk)));
}

function startLauncher() {
  assertHardenedRouterEnv(process.env);
  const here = dirname(fileURLToPath(import.meta.url));
  const mainCandidates = ['/usr/local/lib/node_modules/9router/app/custom-server.js', '/app/custom-server.js'];
  const mainPath = mainCandidates.find(existsSync);
  if (!mainPath) {
    console.error('saul 9router fatal: custom-server.js not found');
    process.exit(1);
  }
  const main = spawn(process.execPath, [mainPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  pipeRedacted(main.stdout, process.stdout);
  pipeRedacted(main.stderr, process.stderr);

  const children = [main];
  let stopping = false;
  function stop(signal) {
    if (stopping) return;
    stopping = true;
    for (const child of children) if (child.exitCode === null) child.kill(signal);
  }
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  main.on('error', (e) => {
    console.error(`saul 9router fatal: main spawn failed (${e.code || 'error'})`);
    process.exitCode = 1;
    stop('SIGTERM');
  });
  main.on('exit', (code, signal) => {
    if (!stopping) {
      stopping = true;
      for (const c of children) if (c !== main && c.exitCode === null) c.kill('SIGTERM');
      process.exitCode = code ?? (signal ? 1 : 0);
    }
  });

  function hasSecret(name) {
    return Array.isArray(name)
      ? name.some(hasSecret)
      : Boolean(process.env[name] || process.env[`${name}_FILE`]);
  }
  function startOptional(label, enabled, keyNames, script) {
    if (process.env[enabled] !== '1') return;
    if (!keyNames.every(hasSecret)) {
      console.warn(`saul ${label} bridge disabled: required secret environment missing`);
      return;
    }
    const child = spawn(process.execPath, [join(here, script)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
    });
    pipeRedacted(child.stdout, process.stdout);
    pipeRedacted(child.stderr, process.stderr);
    children.push(child);
    child.on('error', (e) => console.warn(`saul ${label} bridge spawn warning code=${e.code || 'error'}`));
    child.on('exit', (code, signal) => {
      if (!stopping) console.warn(`saul ${label} bridge exited code=${code ?? 'signal'}`);
    });
  }
  startOptional('asr', 'SAUL_ASR_BRIDGE_ENABLED', ['SAUL_ASR_BRIDGE_KEY', 'SAUL_DASHSCOPE_API_KEY'], 'asr-bridge.mjs');
  startOptional('rerank', 'SAUL_RERANK_BRIDGE_ENABLED', ['SAUL_RERANK_BRIDGE_KEY', 'SAUL_DASHSCOPE_API_KEY'], 'rerank-bridge.mjs');
  startOptional(
    'tts',
    'SAUL_TTS_BRIDGE_ENABLED',
    ['SAUL_TTS_BRIDGE_KEY', 'SAUL_FISH_AUDIO_API_KEY', ['SAUL_TTS_FISH_VOICE_ID', 'SAUL_TTS_VOICE_ID']],
    'tts-bridge.mjs',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startLauncher();
}
