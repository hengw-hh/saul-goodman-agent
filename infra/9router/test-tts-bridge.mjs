import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  applyOpusHeaderGain,
  buildS3ExpressivePayload,
  createFreeCloudCircuit,
  createTtsServer,
  CLOUD_MODELS,
  CLOUD_OPUS_BITRATE,
  FREE_CLOUD_BUDGET_MS,
  FREE_CLOUD_COOLDOWN_MS,
  FREE_CLOUD_FAILURE_THRESHOLD,
  MAX_TEXT,
  stripInlineTags,
} from './tts-bridge.mjs';

const KEY = 'bridge-secret-long-enough-for-tts-tests';
const VOICE = 'fish-voice-id-test-only';

function ogg() {
  const b = Buffer.alloc(27 + 1 + 19);
  b.write('OggS');
  b[26] = 1;
  b[27] = 19;
  b.write('OpusHead', 28);
  b[36] = 1;
  b[37] = 1;
  b.writeInt16LE(0, 28 + 16);
  return b;
}

async function fixture(opts = {}) {
  const server = createTtsServer({
    bridgeKey: KEY,
    fishKey: 'fish-secret-test-only-long',
    voiceId: VOICE,
    log: () => {},
    ...opts,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

async function speech(url, data = {}) {
  return fetch(`${url}/v1/audio/speech`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'saul-tts', input: '<|laugh|>[aside]Saul voice test', ...data }),
  });
}

test('Opus output gain uses RFC 7845 header and preserves encoded audio', () => {
  const src = ogg();
  const out = applyOpusHeaderGain(src, -3);
  assert.ok(out);
  assert.equal(out.readInt16LE(28 + 16), -768);
  assert.notEqual(out.readUInt32LE(22), 0);
  assert.deepEqual(out.subarray(47), src.subarray(47));
  assert.equal(stripInlineTags('<|laugh|>[aside]Hello'), 'Hello');
});

test('free cloud circuit requires consecutive failures before opening, allows one probe after 30s-scale cooldown and backs off', () => {
  assert.equal(FREE_CLOUD_BUDGET_MS, 45_000);
  assert.equal(FREE_CLOUD_COOLDOWN_MS, 30_000);
  assert.equal(FREE_CLOUD_FAILURE_THRESHOLD, 3);
  let now = 0;
  const freeModel = 'fish-audio/s3-pro-free';
  const c = createFreeCloudCircuit({ nowFn: () => now, cooldownMs: 10, maxCooldownMs: 30, failureThreshold: 3 });
  // Single timeout does not immediately trip the circuit into paid fallback.
  const a1 = c.beginAttempt(freeModel);
  c.recordFailure(freeModel, { timedOut: true, isProbe: a1.isProbe });
  assert.equal(c.status().open, false);
  const a2 = c.beginAttempt(freeModel);
  c.recordFailure(freeModel, { timedOut: true, isProbe: a2.isProbe });
  assert.equal(c.status().open, false);
  // 3rd consecutive failure opens the circuit.
  const a3 = c.beginAttempt(freeModel);
  c.recordFailure(freeModel, { timedOut: true, isProbe: a3.isProbe });
  assert.equal(c.status().open, true);
  assert.equal(c.beginAttempt(freeModel).allowed, false);
  now = 11;
  const p = c.beginAttempt(freeModel);
  assert.equal(p.isProbe, true);
  assert.equal(c.beginAttempt(freeModel).allowed, false);
  c.recordFailure(freeModel, { isProbe: p.isProbe });
  assert.equal(c.status().cooldownStep, 2);
});

test('TTS serves audio with balanced latency, 32kbps opus, LRU cache hit, secret hiding, and English-only guard', async () => {
  const seen = [];
  const logs = [];
  const x = await fixture({
    log: (s) => logs.push(s),
    fetchFn: async (_u, o) => {
      seen.push({ headers: o.headers, body: JSON.parse(o.body) });
      return new Response(ogg(), { status: 200, headers: { 'content-type': 'audio/ogg' } });
    },
  });
  try {
    const h = await fetch(`${x.url}/healthz`);
    const hs = await h.text();
    assert.equal(h.status, 200);
    assert.ok(!hs.includes(VOICE) && !hs.includes('fish-secret'));

    const r = await speech(x.url, {
      style: 'witty',
      input: 'English:\n<|laugh|>[aside]Saul voice test\n中文：\n纯中文翻译不该被念出来',
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'audio/ogg');
    assert.equal(r.headers.get('x-saul-tts-provider'), CLOUD_MODELS[0]);
    assert.equal(r.headers.get('x-saul-tts-cache'), 'miss');
    assert.equal(seen[0].body.text, '[sarcastic] Saul voice test');
    assert.equal(seen[0].body.temperature, 0.88);
    assert.equal(seen[0].body.latency, 'balanced');
    assert.equal(seen[0].body.opus_bitrate, CLOUD_OPUS_BITRATE);
    assert.equal(/[\u3400-\u9FFF]/u.test(seen[0].body.text), false);
    assert.equal(seen[0].body.reference_id, VOICE);
    assert.ok(seen[0].body.style.includes('Saul Goodman') && seen[0].body.style.includes('humor'));
    assert.equal(r.headers.get('content-length'), String((await r.arrayBuffer()).byteLength));

    // Identical repeat hits LRU cache without calling upstream Fish Audio again
    const cached = await speech(x.url, {
      style: 'witty',
      input: 'English:\nSaul voice test\n中文：\n重复播报',
    });
    assert.equal(cached.status, 200);
    assert.equal(cached.headers.get('x-saul-tts-cache'), 'hit');
    assert.equal(seen.length, 1);

    const p = await speech(x.url, { style: 'pitch' });
    assert.equal(p.status, 200);
    assert.ok(seen[1].body.style.includes('Better Call Saul!'));
    const c = await speech(x.url, { style: 'courtroom' });
    assert.equal(c.status, 200);
    assert.ok(seen[2].body.style.includes('Chicanery'));

    const zhOnly = await speech(x.url, { input: '纯中文句子不应该进入英文音色' });
    assert.equal(zhOnly.status, 400);
    assert.equal((await zhOnly.json()).error.type, 'english_only_required');
    assert.ok(logs.every((s) => !s.includes(VOICE) && !s.includes('fish-secret') && !s.includes('Saul voice test')));

    const h2 = await (await fetch(`${x.url}/healthz`)).json();
    assert.equal(h2.metrics.okTotal, 4);
    assert.equal(h2.metrics.cacheHits, 1);
    assert.equal(h2.metrics.cacheMisses, 3);
    assert.equal(h2.metrics.cacheHitRate, 0.25);
    assert.equal(h2.metrics.errorBuckets.english_only_required, 1);
    assert.ok(h2.metrics.latencyMs.sampleCount >= 5);
    assert.equal(h2.metrics.freeCircuitTrips, 0);
  } finally {
    await x.close();
  }
});

test('TTS falls back from s3-pro-free to s3-pro when free cloud fails', async () => {
  const tried = [];
  const x = await fixture({
    fetchFn: async (_u, o) => {
      tried.push(o.headers.model);
      if (o.headers.model === 's3-pro-free') return new Response('rate limited', { status: 429 });
      return new Response(ogg(), { status: 200, headers: { 'content-type': 'audio/ogg' } });
    },
  });
  try {
    const r = await speech(x.url, { style: 'default' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-saul-tts-provider'), 'fish-audio/s3-pro');
    assert.deepEqual(tried, ['s3-pro-free', 's3-pro']);
  } finally {
    await x.close();
  }
});

test('TTS enforces auth, size and returns text_fallback after provider failure', async () => {
  const x = await fixture({ fetchFn: async () => new Response('no', { status: 503 }) });
  try {
    const bad = await fetch(`${x.url}/v1/audio/speech`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(bad.status, 401);
    const big = await fetch(`${x.url}/v1/audio/speech`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', 'content-length': '9000' },
      body: '{}',
    }).catch(() => null);
    assert.ok(big === null || big.status === 413);
    const r = await speech(x.url);
    assert.equal(r.status, 503);
    assert.deepEqual(await r.json(), {
      error: { type: 'tts_unavailable', message: 'tts_unavailable', fallback: 'text_fallback' },
    });
  } finally {
    await x.close();
  }
});

test('TTS bounds active provider requests and queue length', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  let calls = 0;
  const x = await fixture({
    fetchFn: async () => {
      calls++;
      await gate;
      return new Response(ogg(), { headers: { 'content-type': 'audio/ogg' } });
    },
  });
  try {
    const reqs = Array.from({ length: 9 }, (_, i) => speech(x.url, { input: `Queue test line ${i}` }));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(calls, 2);
    release();
    const responses = await Promise.all(reqs);
    assert.equal(responses.filter((r) => r.status === 503).length, 1);
  } finally {
    release?.();
    await x.close();
  }
});


test('buildS3ExpressivePayload injects verified S3 cues only for S3 models and strips brackets on legacy speech-1.6 fallback', async () => {
  const witty = buildS3ExpressivePayload('First joke here. Second jab right there. And here comes the punchline!', 'witty');
  assert.ok(witty.text.startsWith('[sarcastic] '));
  assert.ok(witty.text.includes(' [chuckle] And here comes the punchline!'));
  assert.ok(witty.text.length <= MAX_TEXT);

  const whisper = buildS3ExpressivePayload('Lean in close, pal. Keep this quiet.', 'whisper');
  assert.equal(whisper.text, '[whispering] Lean in close, pal. Keep this quiet.');

  const bodiesByModel = {};
  const x = await fixture({
    fetchFn: async (_u, o) => {
      bodiesByModel[o.headers.model] = JSON.parse(o.body);
      if (o.headers.model !== 'speech-1.6') return new Response('busy', { status: 503 });
      return new Response(ogg(), { status: 200, headers: { 'content-type': 'audio/ogg' } });
    },
  });
  try {
    const r = await speech(x.url, { style: 'indignant', input: 'Are you kidding me?!' });
    assert.equal(r.status, 200);
    assert.equal(bodiesByModel['s3-pro-free'].text, '[indignant, sharp] Are you kidding me?!');
    assert.equal(bodiesByModel['speech-1.6'].text, 'Are you kidding me?!');
    assert.equal(bodiesByModel['speech-1.6'].temperature, undefined);
  } finally {
    await x.close();
  }
});

test('TTS coalesces concurrent identical in-flight requests into a single upstream synthesis', async () => {
  let upstreamCalls = 0;
  let releaseUpstream;
  const gate = new Promise((r) => {
    releaseUpstream = r;
  });
  const x = await fixture({
    fetchFn: async () => {
      upstreamCalls++;
      await gate;
      return new Response(ogg(), { status: 200, headers: { 'content-type': 'audio/ogg' } });
    },
  });
  try {
    const p1 = speech(x.url, { input: 'Put that in writing, pal.' });
    const p2 = speech(x.url, { input: 'Put that in writing, pal.' });
    await new Promise((r) => setTimeout(r, 25));
    releaseUpstream();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(upstreamCalls, 1);
    const caches = [r1.headers.get('x-saul-tts-cache'), r2.headers.get('x-saul-tts-cache')].sort();
    assert.deepEqual(caches, ['hit', 'miss']);
  } finally {
    await x.close();
  }
});
