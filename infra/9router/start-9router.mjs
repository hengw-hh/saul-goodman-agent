#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WEAK_PASSWORDS = new Set(['', '123456', 'password', 'admin', 'changeme', 'replace-via-init-saul']);

export const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
export const DEFAULT_MAX_BACKOFF_MS = 30_000;
export const DEFAULT_MAX_RAPID_CRASHES = 5;
export const DEFAULT_CRASH_WINDOW_MS = 60_000;
export const DEFAULT_STABLE_RESET_MS = 60_000;

export const BRIDGE_SPECS = Object.freeze([
  {
    label: 'asr',
    enabledEnv: 'SAUL_ASR_BRIDGE_ENABLED',
    keyNames: ['SAUL_ASR_BRIDGE_KEY', 'SAUL_DASHSCOPE_API_KEY'],
    script: 'asr-bridge.mjs',
    portEnv: 'SAUL_ASR_BRIDGE_PORT',
    defaultPort: 20129,
  },
  {
    label: 'rerank',
    enabledEnv: 'SAUL_RERANK_BRIDGE_ENABLED',
    keyNames: ['SAUL_RERANK_BRIDGE_KEY', 'SAUL_DASHSCOPE_API_KEY'],
    script: 'rerank-bridge.mjs',
    portEnv: 'SAUL_RERANK_BRIDGE_PORT',
    defaultPort: 20131,
  },
  {
    label: 'tts',
    enabledEnv: 'SAUL_TTS_BRIDGE_ENABLED',
    keyNames: ['SAUL_TTS_BRIDGE_KEY', 'SAUL_FISH_AUDIO_API_KEY', ['SAUL_TTS_FISH_VOICE_ID', 'SAUL_TTS_VOICE_ID']],
    script: 'tts-bridge.mjs',
    portEnv: 'SAUL_TTS_BRIDGE_PORT',
    defaultPort: 20130,
  },
]);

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

export function hasSecretEnv(name, env = process.env) {
  return Array.isArray(name)
    ? name.some((item) => hasSecretEnv(item, env))
    : Boolean(env[name] || env[`${name}_FILE`]);
}

export function isBridgeExpectedActive(spec, env = process.env) {
  if (env[spec.enabledEnv] !== '1') return false;
  return spec.keyNames.every((key) => hasSecretEnv(key, env));
}

function pipeRedacted(stream, target) {
  if (!stream) return;
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => target.write(redactRouterLog(chunk)));
}

/**
 * Self-healing supervisor for optional 9Router sidecar bridges (ASR / TTS / Rerank).
 * - Restarts crashed children with exponential backoff (1s -> 2s -> 4s ... capped at 30s).
 * - Resets backoff once a child runs stably for `stableResetMs`.
 * - Invokes `onFatal` if crashes exceed `maxRapidCrashes` within `crashWindowMs`, letting Docker restart the container.
 * - Cancels pending restart timers and kills active children cleanly on `stop(signal)`.
 */
export function createBridgeSupervisor({
  label,
  spawnChild,
  initialBackoffMs = DEFAULT_INITIAL_BACKOFF_MS,
  maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
  maxRapidCrashes = DEFAULT_MAX_RAPID_CRASHES,
  crashWindowMs = DEFAULT_CRASH_WINDOW_MS,
  stableResetMs = DEFAULT_STABLE_RESET_MS,
  onFatal = () => {},
  logger = console,
  nowMs = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let stopping = false;
  let currentChild = null;
  let restartTimer = null;
  let startedAt = 0;
  let consecutiveFailures = 0;
  let crashTimestamps = [];

  function clearPendingRestart() {
    if (restartTimer !== null) {
      clearTimer(restartTimer);
      restartTimer = null;
    }
  }

  function handleChildTermination(child, reasonText) {
    if (child !== currentChild) return;
    currentChild = null;
    if (stopping) return;

    const now = nowMs();
    const uptimeMs = Math.max(0, now - startedAt);
    if (uptimeMs >= stableResetMs) {
      consecutiveFailures = 0;
      crashTimestamps = [];
    }

    crashTimestamps.push(now);
    crashTimestamps = crashTimestamps.filter((ts) => now - ts <= crashWindowMs);
    consecutiveFailures += 1;

    if (crashTimestamps.length >= maxRapidCrashes) {
      stopping = true;
      clearPendingRestart();
      logger.error(
        `saul ${label} bridge fatal: ${crashTimestamps.length} crashes within ${crashWindowMs}ms (${reasonText}); triggering container restart`,
      );
      onFatal(`${label}_crash_loop_exceeded`);
      return;
    }

    const delayMs = Math.min(maxBackoffMs, initialBackoffMs * Math.pow(2, consecutiveFailures - 1));
    logger.warn(
      `saul ${label} bridge exited (${reasonText}); restarting in ${delayMs}ms (attempt=${consecutiveFailures})`,
    );
    clearPendingRestart();
    restartTimer = setTimer(() => {
      restartTimer = null;
      if (!stopping) spawnOnce();
    }, delayMs);
    if (restartTimer && typeof restartTimer.unref === 'function') {
      restartTimer.unref();
    }
  }

  function spawnOnce() {
    if (stopping) return null;
    startedAt = nowMs();
    let child;
    try {
      child = spawnChild();
    } catch (err) {
      const code = err?.code || err?.message || 'spawn_throw';
      const synthetic = {};
      currentChild = synthetic;
      handleChildTermination(synthetic, `spawn_error=${code}`);
      return null;
    }
    currentChild = child;
    let settled = false;
    const onSettled = (reasonText) => {
      if (settled) return;
      settled = true;
      handleChildTermination(child, reasonText);
    };
    child.on('error', (e) => {
      logger.warn(`saul ${label} bridge spawn warning code=${e?.code || 'error'}`);
      onSettled(`error=${e?.code || 'error'}`);
    });
    child.on('exit', (code, signal) => {
      onSettled(`code=${code ?? 'null'} signal=${signal ?? 'none'}`);
    });
    return child;
  }

  return {
    label,
    start() {
      if (stopping || currentChild) return currentChild;
      return spawnOnce();
    },
    stop(signal = 'SIGTERM') {
      if (stopping) return;
      stopping = true;
      clearPendingRestart();
      if (currentChild && currentChild.exitCode === null && typeof currentChild.kill === 'function') {
        try {
          currentChild.kill(signal);
        } catch {
          // ignore already-exited child
        }
      }
    },
    getState() {
      return {
        label,
        stopping,
        consecutiveFailures,
        recentCrashCount: crashTimestamps.length,
        hasActiveChild: Boolean(currentChild && currentChild.exitCode === null),
        hasPendingRestart: restartTimer !== null,
      };
    },
  };
}

/**
 * Unified container healthcheck: verifies main 9Router `/api/health` plus `/healthz`
 * of every sidecar bridge that is actually enabled & configured with required secrets.
 */
export async function checkNineRouterHealth({
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = 4_000,
} = {}) {
  const mainPort = Number(env.PORT || 20128);
  const targets = [{ name: 'nine-router', url: `http://127.0.0.1:${mainPort}/api/health` }];

  for (const spec of BRIDGE_SPECS) {
    if (!isBridgeExpectedActive(spec, env)) continue;
    const port = Number(env[spec.portEnv] || spec.defaultPort);
    targets.push({ name: `${spec.label}-bridge`, url: `http://127.0.0.1:${port}/healthz` });
  }

  const results = await Promise.all(
    targets.map(async (target) => {
      try {
        const res = await fetchImpl(target.url, {
          method: 'GET',
          signal: AbortSignal.timeout(timeoutMs),
        });
        return { name: target.name, url: target.url, ok: Boolean(res.ok), status: res.status };
      } catch (err) {
        return {
          name: target.name,
          url: target.url,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );

  const ok = results.every((r) => r.ok);
  return { ok, checks: results };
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

  const supervisors = [];
  let stopping = false;
  function stop(signal) {
    if (stopping) return;
    stopping = true;
    for (const sup of supervisors) sup.stop(signal);
    if (main.exitCode === null) {
      try {
        main.kill(signal);
      } catch {
        // ignore
      }
    }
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
      for (const sup of supervisors) sup.stop('SIGTERM');
      process.exitCode = code ?? (signal ? 1 : 0);
    }
  });

  function startOptional(spec) {
    if (process.env[spec.enabledEnv] !== '1') return;
    if (!spec.keyNames.every((key) => hasSecretEnv(key, process.env))) {
      console.warn(`saul ${spec.label} bridge disabled: required secret environment missing`);
      return;
    }
    const sup = createBridgeSupervisor({
      label: spec.label,
      spawnChild: () => {
        const child = spawn(process.execPath, [join(here, spec.script)], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
        });
        pipeRedacted(child.stdout, process.stdout);
        pipeRedacted(child.stderr, process.stderr);
        return child;
      },
      onFatal: () => {
        process.exitCode = 1;
        stop('SIGTERM');
      },
    });
    supervisors.push(sup);
    sup.start();
  }

  for (const spec of BRIDGE_SPECS) {
    startOptional(spec);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.includes('--healthcheck')) {
    checkNineRouterHealth()
      .then((report) => {
        if (!report.ok) {
          const failed = report.checks.filter((c) => !c.ok).map((c) => `${c.name}:${c.status ?? c.error}`);
          console.error(`nine-router healthcheck failed: ${failed.join(', ')}`);
          process.exit(1);
        }
        process.exit(0);
      })
      .catch((err) => {
        console.error(`nine-router healthcheck error: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      });
  } else {
    startLauncher();
  }
}
