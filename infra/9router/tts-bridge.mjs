#!/usr/bin/env node
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_CLOUD_MODELS = Object.freeze([
  'fish-audio/s3-pro-free',
  'fish-audio/s3-pro',
  'fish-audio/speech-1.6',
]);
export const ALL_ALLOWED_CLOUD_MODELS = Object.freeze([
  'fish-audio/s3-pro',
  'fish-audio/speech-1.6',
  'fish-audio/s1',
  'fish-audio/s3-pro-free',
]);
export function resolveCloudModels(raw = process.env.SAUL_TTS_CLOUD_MODELS) {
  if (!raw || typeof raw !== 'string') return [...DEFAULT_CLOUD_MODELS];
  const parsed = raw
    .split(/[\s,;]+/u)
    .map((s) => s.trim())
    .filter((s) => ALL_ALLOWED_CLOUD_MODELS.includes(s));
  return parsed.length > 0 ? [...new Set(parsed)] : [...DEFAULT_CLOUD_MODELS];
}
export const CLOUD_MODELS = Object.freeze(resolveCloudModels());
export const CLOUD_GAIN_DB = -3;
export const CLOUD_OPUS_BITRATE = 32000;
export const CLOUD_CONCURRENCY = 2;
export const MAX_TTS_QUEUE = 6;
export const MAX_TTS_CACHE = 64;
export const TTS_CACHE_TTL_MS = 15 * 60_000;
export const FREE_CLOUD_BUDGET_MS = 45_000;
export const CLOUD_BUDGET_MS = 25_000;
export const DEFAULT_DEADLINE_MS = 75_000;
export const MAX_TEXT = 1200;
export const MAX_BODY = 8192;
export const MAX_AUDIO = 12 * 1024 * 1024;
export const FREE_CLOUD_COOLDOWN_MS = 30_000;
export const FREE_CLOUD_MAX_COOLDOWN_MS = 120_000;
export const FREE_CLOUD_FAILURE_THRESHOLD = 3;
export const STYLES = new Set([
  'default',
  'pitch',
  'indignant',
  'courtroom',
  'sharp',
  'witty',
  'whisper',
  'serious',
  'empathetic',
]);

const HERE = dirname(fileURLToPath(import.meta.url));
function loadSaulStyleProfile() {
  const candidates = [
    process.env.SAUL_VOICE_STYLE_PATH,
    '/opt/saul/saul-voice-style.json',
    join(HERE, '..', '..', 'knowledge-seed', 'saul-voice-style.json'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        return JSON.parse(readFileSync(p, 'utf8'));
      } catch {}
    }
  }
  return null;
}
const STYLE_PROFILE = loadSaulStyleProfile();
const DEFAULT_PERSONA =
  STYLE_PROFILE?.cloudPersona ||
  'Saul Goodman (Jimmy McGill), middle-aged American strip-mall defense lawyer and born salesman from Albuquerque. Raspy warm baritone, crisp articulation, lively rhythmic cadence.';
const STYLE_PROMPTS = {
  default:
    STYLE_PROFILE?.emotions?.default ||
    'Relaxed, street-smart, lightly wry and effortlessly confident; punch the key leverage words and land endings cleanly.',
  pitch:
    STYLE_PROFILE?.emotions?.pitch ||
    'Classic late-night TV commercial salesman mode (Better Call Saul!): bold projection, upbeat dramatic cadence, crisp breath beats before punchlines.',
  courtroom:
    STYLE_PROFILE?.emotions?.courtroom ||
    'Courtroom cross-examination and bar hearing mode (Chicanery): razor-sharp pacing, escalating tension, deliberate pause before the decisive fact.',
  sharp: STYLE_PROFILE?.emotions?.courtroom || 'Sharp, direct, crisp pacing.',
  witty:
    STYLE_PROFILE?.emotions?.witty ||
    'Streetwise dark humor and playful banter mode: brisk tempo, wry grin in the voice, comedic beat before the twist.',
  serious:
    STYLE_PROFILE?.emotions?.serious ||
    'Unmasked Jimmy McGill mode: slower cadence, lower grounded voice, restrained and sincere.',
  empathetic:
    STYLE_PROFILE?.emotions?.empathetic ||
    'Sticking up for the little guy mode: warm steady opening shifting into practical loyal energy.',
};
const DEFAULT_S3_CUES = {
  default: { open: '[confident, lively]', temperature: 0.85, top_p: 0.85 },
  pitch: { open: '[excited, upbeat]', mid: '[excited]', temperature: 0.88, top_p: 0.88 },
  indignant: { open: '[indignant, sharp]', mid: '[sarcastic]', temperature: 0.86, top_p: 0.86 },
  courtroom: { open: '[indignant, sharp]', temperature: 0.84, top_p: 0.85 },
  sharp: { open: '[indignant, sharp]', temperature: 0.84, top_p: 0.85 },
  witty: { open: '[sarcastic]', mid: '[chuckle]', temperature: 0.88, top_p: 0.88 },
  whisper: { open: '[whispering]', temperature: 0.8, top_p: 0.85 },
  serious: { open: '[serious]', temperature: 0.72, top_p: 0.8 },
  empathetic: { open: '[warm, reassuring]', temperature: 0.75, top_p: 0.82 },
};

/**
 * Format clean English speech text with ASR-verified Fish Audio S3 square-bracket acting cues.
 * Visible WhatsApp/Web chat text stays 100% tag-free; cues are injected ONLY for S3 models
 * (never for legacy speech-1.6 fallback, which receives plain text).
 */
export function buildS3ExpressivePayload(cleanText, style = 'default') {
  const cues = STYLE_PROFILE?.s3VoiceCues?.[style] || DEFAULT_S3_CUES[style] || DEFAULT_S3_CUES.default;
  const openTag = typeof cues.open === 'string' && /^\[[a-z,\s-]{2,32}\]$/iu.test(cues.open) ? cues.open : '[confident, lively]';
  const midTag = typeof cues.mid === 'string' && /^\[[a-z,\s-]{2,32}\]$/iu.test(cues.mid) ? cues.mid : '';

  let expressive = cleanText;
  if (midTag) {
    // Optionally drop one expressive beat before the final sentence on 3+ sentence replies.
    const sentences = cleanText.match(/[^.!?]+[.!?]+(?:\s+|$)/gu);
    if (sentences && sentences.length >= 3) {
      const head = sentences.slice(0, -1).join('').trimEnd();
      const tail = sentences[sentences.length - 1].trimStart();
      const candidate = `${openTag} ${head} ${midTag} ${tail}`;
      if (candidate.length <= MAX_TEXT) {
        expressive = candidate;
      }
    }
  }
  if (expressive === cleanText) {
    const candidate = `${openTag} ${cleanText}`;
    expressive = candidate.length <= MAX_TEXT ? candidate : cleanText;
  }
  return {
    text: expressive,
    temperature: typeof cues.temperature === 'number' ? cues.temperature : 0.85,
    top_p: typeof cues.top_p === 'number' ? cues.top_p : 0.85,
  };
}

function styleInstruction(style) {
  return `${DEFAULT_PERSONA} ${STYLE_PROMPTS[style] || STYLE_PROMPTS.default}`;
}

const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/u;
const CJK_FULLWIDTH_RE = /[\u3000-\u303F\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]+/gu;
const ENGLISH_WORD_RE = /[A-Za-z]{2,}/u;
export function extractEnglishSpeech(text) {
  const lines = String(text || '')
    .replace(/<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?>/giu, ' ')
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter(Boolean);
  const kept = [];
  let inZh = false;
  for (const raw of lines) {
    if (/^(?:中文(?:翻译|对照|版|解析)?|汉语|chinese|zh(?:-cn)?|cn|译文|翻译)\s*[:：-]?\s*/iu.test(raw)) {
      inZh = true;
      continue;
    }
    if (/^(?:english(?:\s+version|\s+spoken|\s+line)?|en|voice|spoken|saul\s*\(en\)|英文(?:原声|台词|版|口语)?)\s*[:：-]?\s*$/iu.test(raw)) {
      inZh = false;
      continue;
    }
    const isEnHeader =
      /^(?:english(?:\s+version|\s+spoken|\s+line)?|en|voice|spoken|saul\s*\(en\)|英文(?:原声|台词|版|口语)?)\s*[:：-]?\s*/iu.test(raw);
    if (isEnHeader) inZh = false;
    if (inZh) continue;
    const line = raw
      .replace(
        /^(?:english(?:\s+version|\s+spoken|\s+line)?|en|voice|spoken|saul\s*\(en\)|英文(?:原声|台词|版|口语)?)\s*[:：-]?\s*/iu,
        '',
      )
      .trim();
    if (!line) continue;
    if (!CJK_CHAR_RE.test(line) && ENGLISH_WORD_RE.test(line)) kept.push(line);
  }
  let out = kept.join(' ').trim();
  if (!out) {
    const fb = [];
    for (const raw of lines) {
      if (/^(?:中文(?:翻译|对照|版|解析)?|汉语|chinese|zh(?:-cn)?|cn|译文|翻译)\s*[:：-]?\s*/iu.test(raw)) break;
      const cleaned = raw
        .replace(/^(?:english|en|英文)\s*[:：-]?\s*/iu, '')
        .replace(CJK_FULLWIDTH_RE, ' ')
        .replace(/\s{2,}/gu, ' ')
        .trim();
      if (cleaned && ENGLISH_WORD_RE.test(cleaned)) fb.push(cleaned);
    }
    out = fb.join(' ').trim();
  }
  out = out.replace(CJK_FULLWIDTH_RE, ' ').replace(/\s{2,}/gu, ' ').trim();
  return out && !CJK_CHAR_RE.test(out) && ENGLISH_WORD_RE.test(out) ? out : '';
}

const MIME = { opus: 'audio/ogg', mp3: 'audio/mpeg', wav: 'audio/wav' };
const digest = (s) => createHash('sha256').update(String(s || '')).digest();
const auth = (a, k) => Boolean(k) && timingSafeEqual(digest(a || ''), digest(`Bearer ${k}`));
const failure = () => ({ error: { type: 'tts_unavailable', message: 'tts_unavailable', fallback: 'text_fallback' } });
function readKey(k) {
  return process.env[k] || (process.env[`${k}_FILE`] ? readFileSync(process.env[`${k}_FILE`], 'utf8').trim() : '');
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) {
        reject(Error('large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function safeFormat(f) {
  return ['opus', 'mp3', 'wav'].includes(f) ? f : 'opus';
}
async function readAudio(response) {
  if (!response.body) throw Error('audio_invalid');
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_AUDIO) {
      await reader.cancel();
      throw Error('audio_invalid');
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts, size);
}

export function createFreeCloudCircuit({
  nowFn = () => Date.now(),
  cooldownMs = FREE_CLOUD_COOLDOWN_MS,
  maxCooldownMs = FREE_CLOUD_MAX_COOLDOWN_MS,
  failureThreshold = FREE_CLOUD_FAILURE_THRESHOLD,
} = {}) {
  let failures = 0;
  let until = 0;
  let step = 0;
  let probe = false;
  let trips = 0;
  const isTracked = (model) => model === 'fish-audio/s3-pro-free';
  function beginAttempt(model = 'fish-audio/s3-pro-free') {
    if (!isTracked(model)) return { allowed: true, isProbe: false };
    const now = nowFn();
    if (now < until || probe) return { allowed: false, isProbe: false };
    if (until > 0) {
      probe = true;
      return { allowed: true, isProbe: true };
    }
    return { allowed: true, isProbe: false };
  }
  function recordSuccess(model) {
    if (!isTracked(model)) return;
    failures = 0;
    until = 0;
    step = 0;
    probe = false;
  }
  function recordFailure(model, { isProbe = false } = {}) {
    if (!isTracked(model)) return;
    if (isProbe) probe = false;
    failures++;
    if (isProbe || failures >= failureThreshold) {
      until = nowFn() + Math.min(maxCooldownMs, cooldownMs * 2 ** step);
      step++;
      trips++;
    }
  }
  function status() {
    return {
      open: nowFn() < until,
      cooldownRemainingMs: Math.max(0, until - nowFn()),
      consecutiveFailures: failures,
      cooldownStep: step,
      probeInFlight: probe,
      trips,
    };
  }
  return {
    beginAttempt,
    recordSuccess,
    recordFailure,
    releaseProbe(isProbe) {
      if (isProbe) probe = false;
    },
    status,
  };
}

function crcOgg(buf) {
  let crc = 0;
  for (const b of buf) {
    crc = (crc ^ (b << 24)) >>> 0;
    for (let j = 0; j < 8; j++) crc = crc & 0x80000000 ? ((crc << 1) ^ 0x04c11db7) >>> 0 : (crc << 1) >>> 0;
  }
  return crc >>> 0;
}
export function applyOpusHeaderGain(audio, gainDb = CLOUD_GAIN_DB) {
  if (!Buffer.isBuffer(audio) || audio.length < 47 || audio.toString('ascii', 0, 4) !== 'OggS') return null;
  const segs = audio[26];
  const header = 27 + segs;
  if (audio.length < header + 19) return null;
  let len = 0;
  for (let i = 0; i < segs; i++) len += audio[27 + i];
  const end = header + len;
  if (end > audio.length || audio.toString('ascii', header, header + 8) !== 'OpusHead') return null;
  const out = Buffer.from(audio);
  out.writeInt16LE(Math.max(-32768, Math.min(32767, out.readInt16LE(header + 16) + Math.round(gainDb * 256))), header + 16);
  out.writeUInt32LE(0, 22);
  out.writeUInt32LE(crcOgg(out.subarray(0, end)), 22);
  return out;
}
export function stripInlineTags(text) {
  return String(text)
    .replace(/<\|[^|]*\|>/gu, '')
    .replace(/\[[^\[\]\r\n]{1,40}\]/gu, '')
    .replace(/[\[\]]/gu, '')
    .replace(/[ \t]{2,}/gu, ' ')
    .trim();
}
export async function convertAudio(
  audio,
  inputFormat,
  outputFormat,
  { spawnFn = spawn, deadline = Date.now() + CLOUD_BUDGET_MS, gainDb = CLOUD_GAIN_DB } = {},
) {
  if (inputFormat === 'opus' && outputFormat === 'opus') {
    const lossless = applyOpusHeaderGain(audio, gainDb);
    if (lossless) return lossless;
  }
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', 'pipe:0'];
    if (gainDb) args.push('-af', `volume=${gainDb}dB`);
    if (outputFormat === 'opus') args.push('-c:a', 'libopus', '-b:a', '32k', '-f', 'ogg');
    else if (outputFormat === 'mp3') args.push('-c:a', 'libmp3lame', '-b:a', '96k', '-f', 'mp3');
    else args.push('-ar', '24000', '-f', 'wav');
    args.push('pipe:1');
    const p = spawnFn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'ignore'] });
    let total = 0;
    const chunks = [];
    const timer = setTimeout(() => {
      p.kill('SIGKILL');
      reject(Error('timeout'));
    }, Math.max(1, deadline - Date.now()));
    p.stdout.on('data', (c) => {
      total += c.length;
      if (total <= MAX_AUDIO) chunks.push(c);
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      const b = Buffer.concat(chunks);
      const valid =
        outputFormat === 'opus'
          ? b.toString('ascii', 0, 4) === 'OggS'
          : outputFormat === 'wav'
            ? b.toString('ascii', 0, 4) === 'RIFF'
            : b.toString('ascii', 0, 3) === 'ID3' || (b[0] === 255 && (b[1] & 224) === 224);
      if (code || total > MAX_AUDIO || !valid) reject(Error('audio_invalid'));
      else resolve(b);
    });
    p.stdin.on('error', () => {});
    p.stdin.end(audio);
  });
}

export function createTtsServer({
  bridgeKey,
  fishKey,
  voiceId = process.env.SAUL_TTS_FISH_VOICE_ID || process.env.SAUL_TTS_VOICE_ID,
  cloudModels = resolveCloudModels(),
  fishUrl = 'https://api.fish.audio/v1/tts',
  fetchFn = fetch,
  spawnFn = spawn,
  log = console.info,
  deadlineMs = DEFAULT_DEADLINE_MS,
  cacheTtlMs = TTS_CACHE_TTL_MS,
  maxCacheEntries = MAX_TTS_CACHE,
  circuit = createFreeCloudCircuit(),
} = {}) {
  const url = new URL(fishUrl);
  if (url.protocol !== 'https:' || !['api.fish.audio', 'fish.audio'].includes(url.hostname)) {
    throw Error('invalid_fish_endpoint');
  }
  const activeModels = Array.isArray(cloudModels) && cloudModels.length > 0 ? [...cloudModels] : [...DEFAULT_CLOUD_MODELS];
  const audioCache = new Map();
  const inFlight = new Map();
  let active = 0;
  const queue = [];
  const latencies = [];
  const stats = {
    requestsTotal: 0,
    okTotal: 0,
    errorTotal: 0,
    fallbackTotal: 0,
    cacheHits: 0,
    cacheMisses: 0,
    modelCounts: {},
    errorBuckets: {},
  };

  function latencySummary() {
    if (latencies.length === 0) return { p50: 0, p95: 0, max: 0, sampleCount: 0 };
    const sorted = [...latencies].sort((a, b) => a - b);
    const pick = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
    return { p50: pick(50), p95: pick(95), max: sorted[sorted.length - 1], sampleCount: sorted.length };
  }

  function readCache(key) {
    if (maxCacheEntries <= 0 || cacheTtlMs <= 0) return null;
    const hit = audioCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > cacheTtlMs) {
      audioCache.delete(key);
      return null;
    }
    audioCache.delete(key);
    audioCache.set(key, hit);
    return hit;
  }

  function writeCache(key, entry) {
    if (maxCacheEntries <= 0 || cacheTtlMs <= 0) return;
    if (audioCache.has(key)) audioCache.delete(key);
    audioCache.set(key, { ...entry, at: Date.now() });
    while (audioCache.size > maxCacheEntries) {
      const oldest = audioCache.keys().next().value;
      if (oldest === undefined) break;
      audioCache.delete(oldest);
    }
  }

  async function acquire() {
    if (active < CLOUD_CONCURRENCY) {
      active++;
      return () => {
        active--;
        queue.shift()?.();
      };
    }
    if (queue.length >= MAX_TTS_QUEUE) throw Error('busy');
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        const i = queue.indexOf(wake);
        if (i >= 0) queue.splice(i, 1);
        reject(Error('queue_timeout'));
      }, deadlineMs);
      function wake() {
        clearTimeout(t);
        resolve();
      }
      queue.push(wake);
    });
    active++;
    return () => {
      active--;
      queue.shift()?.();
    };
  }

  return createServer(async (req, res) => {
    const start = Date.now();
    let request = 'none';
    const send = (status, body, type = 'application/json', extraHeaders = {}) => {
      const ms = Date.now() - start;
      const b = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
      res.writeHead(status, { 'content-type': type, 'content-length': b.length, ...extraHeaders });
      res.end(b);
      if (req.url !== '/healthz') {
        stats.requestsTotal++;
        if (status === 200) {
          stats.okTotal++;
          const provider = extraHeaders['x-saul-tts-provider'];
          if (provider) stats.modelCounts[provider] = (stats.modelCounts[provider] || 0) + 1;
          if (extraHeaders['x-saul-tts-cache'] === 'hit') stats.cacheHits++;
          else if (extraHeaders['x-saul-tts-cache'] === 'miss') stats.cacheMisses++;
        } else {
          stats.errorTotal++;
          const errType = body?.error?.type || `http_${status}`;
          stats.errorBuckets[errType] = (stats.errorBuckets[errType] || 0) + 1;
          if (body?.error?.fallback === 'text_fallback') stats.fallbackTotal++;
        }
        latencies.push(Math.max(0, ms));
        if (latencies.length > 256) latencies.shift();
        log(JSON.stringify({ request, outcome: status === 200 ? 'ok' : 'unavailable', ms }));
      }
    };
    if (req.method === 'GET' && req.url === '/healthz') {
      const cStatus = circuit.status();
      const cacheLookups = stats.cacheHits + stats.cacheMisses;
      return send(200, {
        status: 'ready',
        models: activeModels,
        circuit: cStatus,
        cloudConcurrency: CLOUD_CONCURRENCY,
        queueLimit: MAX_TTS_QUEUE,
        cacheSize: audioCache.size,
        metrics: {
          ...stats,
          cacheHitRate: cacheLookups > 0 ? Number((stats.cacheHits / cacheLookups).toFixed(4)) : 0,
          freeCircuitTrips: cStatus.trips,
          latencyMs: latencySummary(),
        },
      });
    }
    if (req.method !== 'POST' || req.url !== '/v1/audio/speech') {
      return send(404, { error: { type: 'not_found', message: 'not_found' } });
    }
    if (!auth(req.headers.authorization, bridgeKey)) {
      return send(401, { error: { type: 'unauthorized', message: 'unauthorized' } });
    }
    const length = Number(req.headers['content-length'] || 0);
    if (length > MAX_BODY || length < 1) {
      return send(413, { error: { type: 'payload_too_large', message: 'payload_too_large' } });
    }
    let data;
    try {
      data = JSON.parse((await readBody(req, MAX_BODY)).toString('utf8'));
    } catch {
      return send(400, { error: { type: 'invalid_request', message: 'invalid_request' } });
    }
    if (
      ![undefined, 'saul-tts', ...ALL_ALLOWED_CLOUD_MODELS].includes(data.model) ||
      typeof data.input !== 'string' ||
      !data.input.trim() ||
      data.input.length > MAX_TEXT
    ) {
      return send(400, { error: { type: 'invalid_request', message: 'invalid_request' } });
    }
    if ((data.voice ?? 'saul-v1') !== 'saul-v1') {
      return send(400, { error: { type: 'invalid_request', message: 'invalid_request' } });
    }
    const style = data.style || 'default';
    const format = safeFormat(data.response_format);
    if (!STYLES.has(style)) {
      return send(400, { error: { type: 'invalid_request', message: 'invalid_request' } });
    }
    request = createHash('sha256').update(data.input).digest('hex').slice(0, 12);
    const stripped = data.stripInlineTags === false ? data.input : stripInlineTags(data.input);
    if (!stripped) return send(400, { error: { type: 'invalid_request', message: 'invalid_request' } });
    const englishOnly = process.env.SAUL_TTS_ENGLISH_ONLY !== '0';
    const text = englishOnly ? extractEnglishSpeech(stripped) : stripped;
    if (!text) {
      return send(400, {
        error: { type: 'english_only_required', message: 'english_only_required', fallback: 'text_fallback' },
      });
    }
    if (!fishKey || !voiceId) return send(503, failure());

    const cacheKey = createHash('sha256').update(`${voiceId}|${style}|${format}|${text}`).digest('hex');
    const cached = readCache(cacheKey);
    if (cached) {
      return send(200, cached.audio, MIME[format], {
        'x-saul-tts-provider': cached.model,
        'x-saul-tts-cache': 'hit',
        'x-saul-tts-circuit': circuit.status().open ? 'open' : 'closed',
      });
    }

    const existingJob = inFlight.get(cacheKey);
    if (existingJob) {
      const shared = await existingJob;
      if (shared) {
        return send(200, shared.audio, MIME[format], {
          'x-saul-tts-provider': shared.model,
          'x-saul-tts-cache': 'hit',
          'x-saul-tts-coalesced': '1',
          'x-saul-tts-circuit': circuit.status().open ? 'open' : 'closed',
        });
      }
      return send(503, failure());
    }

    const synthesizeJob = (async () => {
      const deadline = Date.now() + Math.min(deadlineMs, DEFAULT_DEADLINE_MS);
      let release;
      try {
        release = await acquire();
      } catch {
        return null;
      }
      try {
        for (let i = 0; i < activeModels.length; i++) {
          const model = activeModels[i];
          const attempt = circuit.beginAttempt(model);
          if (!attempt.allowed) continue;
          const modelBudgetMs = model === 'fish-audio/s3-pro-free' ? FREE_CLOUD_BUDGET_MS : CLOUD_BUDGET_MS;
          const remaining = Math.min(modelBudgetMs, deadline - Date.now());
          if (remaining <= 0) {
            circuit.releaseProbe(attempt.isProbe);
            break;
          }
          try {
            const fishModel = model.replace(/^fish-audio\//, '');
            const isS3 = fishModel.startsWith('s3');
            const s3Payload = isS3 ? buildS3ExpressivePayload(text, style) : null;
            const r = await fetchFn(url, {
              method: 'POST',
              redirect: 'error',
              signal: AbortSignal.timeout(remaining),
              headers: {
                authorization: `Bearer ${fishKey}`,
                'content-type': 'application/json',
                model: fishModel,
                accept: 'audio/ogg, audio/*',
              },
              body: JSON.stringify({
                text: s3Payload ? s3Payload.text : text,
                reference_id: voiceId,
                format,
                latency: 'balanced',
                ...(format === 'opus' ? { opus_bitrate: CLOUD_OPUS_BITRATE } : {}),
                ...(s3Payload ? { temperature: s3Payload.temperature, top_p: s3Payload.top_p } : {}),
                style: styleInstruction(style),
              }),
            });
            if (!r.ok) {
              circuit.recordFailure(model, { isProbe: attempt.isProbe });
              continue;
            }
            let audio = await readAudio(r);
            if (audio.length < 32) {
              circuit.recordFailure(model, { isProbe: attempt.isProbe });
              continue;
            }
            const type = (r.headers.get('content-type') || '').toLowerCase();
            const inFmt = type.includes('mpeg') || type.includes('mp3') ? 'mp3' : type.includes('wav') ? 'wav' : 'opus';
            if (format === 'opus' && inFmt === 'opus') {
              audio =
                applyOpusHeaderGain(audio, CLOUD_GAIN_DB) ||
                (await convertAudio(audio, inFmt, format, { spawnFn, deadline, gainDb: CLOUD_GAIN_DB }));
            } else {
              audio = await convertAudio(audio, inFmt, format, { spawnFn, deadline, gainDb: CLOUD_GAIN_DB });
            }
            circuit.recordSuccess(model);
            writeCache(cacheKey, { audio, model });
            return { audio, model };
          } catch (e) {
            circuit.recordFailure(model, {
              timedOut: e?.name === 'TimeoutError' || e?.name === 'AbortError' || e?.message === 'timeout',
              isProbe: attempt.isProbe,
            });
          }
        }
        return null;
      } finally {
        release?.();
      }
    })();

    inFlight.set(cacheKey, synthesizeJob);
    try {
      const outcome = await synthesizeJob;
      if (!outcome) return send(503, failure());
      return send(200, outcome.audio, MIME[format], {
        'x-saul-tts-provider': outcome.model,
        'x-saul-tts-cache': 'miss',
        'x-saul-tts-circuit': circuit.status().open ? 'open' : 'closed',
      });
    } finally {
      inFlight.delete(cacheKey);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.SAUL_TTS_BRIDGE_PORT || 20130);
  try {
    const server = createTtsServer({
      bridgeKey: readKey('SAUL_TTS_BRIDGE_KEY'),
      fishKey: readKey('SAUL_FISH_AUDIO_API_KEY'),
      voiceId: readKey('SAUL_TTS_FISH_VOICE_ID') || readKey('SAUL_TTS_VOICE_ID'),
    });
    server.listen(port, '127.0.0.1', () => console.info(`saul tts bridge listening port=${port}`));
  } catch (e) {
    console.error(`saul tts bridge unavailable reason=${e.message}`);
    process.exitCode = 1;
  }
}
