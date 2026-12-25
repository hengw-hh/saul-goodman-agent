#!/usr/bin/env node
// Reproducible end-to-end reply latency benchmark for Saul Goodman Agent.
// Measures real chat TTFT, English-section completion time, total chat latency,
// TTS Opus synthesis latency, and optional RAG embedding latency without logging secrets.
import { writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

const WEB_URL = (process.env.SAUL_WEB_URL || 'http://127.0.0.1:18800').replace(/\/+$/u, '');
const EMBED_URL = (process.env.SAUL_EMBEDDING_BASE_URL || 'http://127.0.0.1:11434/v1').replace(/\/+$/u, '');
const EMBED_MODEL = process.env.SAUL_EMBEDDING_MODEL || 'bge-m3';

const DEFAULT_PROMPTS = [
  '房东突然说下个月要涨租违约，我该怎么办？',
  '客户拖欠三个月尾款不给，第一步怎么逼他回话？',
  '公司逼我签自愿离职协议，不签就威胁调岗怎么办？',
  '合伙人想私下改股权比例，我手里只有微信聊天记录怎么办？',
  '物业乱收高额违约金还停我门禁卡，怎么反击最有效？',
];

function parseArgs(argv) {
  const opts = { runs: 5, label: 'run', out: '', skipTts: false, skipRag: false, sessionMode: 'fresh' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--runs') opts.runs = Math.max(1, Number(argv[++i]) || 5);
    else if (a === '--label') opts.label = argv[++i] || 'run';
    else if (a === '--out') opts.out = argv[++i] || '';
    else if (a === '--skip-tts') opts.skipTts = true;
    else if (a === '--skip-rag') opts.skipRag = true;
    else if (a === '--session-mode') opts.sessionMode = argv[++i] || 'fresh';
  }
  return opts;
}

function stats(values) {
  const clean = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (clean.length === 0) return { n: 0, median: null, min: null, max: null, mean: null };
  const mid = Math.floor(clean.length / 2);
  const median = clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
  const mean = clean.reduce((a, b) => a + b, 0) / clean.length;
  return {
    n: clean.length,
    median: Math.round(median),
    min: Math.round(clean[0]),
    max: Math.round(clean[clean.length - 1]),
    mean: Math.round(mean),
  };
}

function oggOpusDurationMs(buf) {
  const idx = buf.lastIndexOf('OggS');
  if (idx < 0 || idx + 14 > buf.length) return null;
  const granule = buf.readBigInt64LE(idx + 6);
  if (granule <= 0n) return null;
  return Math.round(Number(granule) / 48);
}

async function runChatTurn(prompt, sessionKey) {
  const t0 = performance.now();
  const res = await fetch(`${WEB_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionKey,
      historyMode: 'session_delta',
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  const headersMs = performance.now() - t0;
  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => '');
    return { ok: false, status: res.status, headersMs, error: errText.slice(0, 200) };
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let fullReply = '';
  let ttftMs = null;
  let enDoneMs = null;
  let chunks = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:') || line === 'data: [DONE]') continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const j = JSON.parse(payload);
        if (j.error) {
          return { ok: false, status: res.status, headersMs, error: j.error.message || 'sse_error' };
        }
        const delta = j.choices?.[0]?.delta?.content ?? j.choices?.[0]?.message?.content ?? '';
        if (delta) {
          chunks++;
          if (ttftMs === null) ttftMs = performance.now() - t0;
          fullReply += delta;
          if (enDoneMs === null && /\*\*English[：:]\*\*/iu.test(fullReply)) {
            enDoneMs = performance.now() - t0;
          }
        }
      } catch {}
    }
  }

  const totalMs = performance.now() - t0;
  const zhIdx = fullReply.search(/\*\*中文[：:]\*\*/u);
  const enIdx = fullReply.search(/\*\*English[：:]\*\*/iu);
  let zhPart = '';
  let enPart = '';
  if (zhIdx >= 0 && enIdx >= 0) {
    if (zhIdx < enIdx) {
      zhPart = fullReply.slice(zhIdx, enIdx).replace(/^\*\*中文[：:]\*\*/u, '').trim();
      enPart = fullReply.slice(enIdx).replace(/^\*\*English[：:]\*\*/iu, '').trim();
    } else {
      enPart = fullReply.slice(enIdx, zhIdx).replace(/^\*\*English[：:]\*\*/iu, '').trim();
      zhPart = fullReply.slice(zhIdx).replace(/^\*\*中文[：:]\*\*/u, '').trim();
    }
  }
  return {
    ok: Boolean(enPart && zhPart),
    status: res.status,
    headersMs: Math.round(headersMs),
    ttftMs: ttftMs === null ? null : Math.round(ttftMs),
    enDoneMs: enDoneMs === null ? null : Math.round(enDoneMs),
    zhGenMs: enDoneMs === null ? null : Math.round(totalMs - enDoneMs),
    totalMs: Math.round(totalMs),
    chunks,
    enChars: enPart.length,
    zhChars: zhPart.length,
    totalChars: fullReply.length,
    reply: fullReply,
  };
}

async function runTts(replyText) {
  const t0 = performance.now();
  const res = await fetch(`${WEB_URL}/api/voice/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: replyText, format: 'opus' }),
  });
  const ttfbMs = performance.now() - t0;
  const buf = Buffer.from(await res.arrayBuffer());
  const totalMs = performance.now() - t0;
  const oggValid = buf.length >= 64 && buf.subarray(0, 4).toString('ascii') === 'OggS';
  return {
    ok: res.ok && oggValid,
    status: res.status,
    provider: res.headers.get('x-saul-tts-provider') || 'unknown',
    cache: res.headers.get('x-saul-tts-cache') || 'unknown',
    ttfbMs: Math.round(ttfbMs),
    totalMs: Math.round(totalMs),
    audioBytes: buf.length,
    audioDurationMs: oggValid ? oggOpusDurationMs(buf) : null,
    oggValid,
  };
}

async function runRagEmbed(query) {
  const t0 = performance.now();
  const res = await fetch(`${EMBED_URL}/embeddings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ollama' },
    body: JSON.stringify({ model: EMBED_MODEL, input: query }),
  });
  const data = await res.json().catch(() => null);
  const totalMs = performance.now() - t0;
  const dim = Array.isArray(data?.data?.[0]?.embedding) ? data.data[0].embedding.length : 0;
  return { ok: res.ok && dim > 0, status: res.status, totalMs: Math.round(totalMs), dim };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const runId = Date.now();
  const sharedSession = `agent:main:web:case:bench-shared-${runId}`;
  const records = [];
  let errors = 0;

  for (let i = 0; i < opts.runs; i++) {
    const prompt = DEFAULT_PROMPTS[i % DEFAULT_PROMPTS.length];
    const sessionKey = opts.sessionMode === 'shared' ? sharedSession : `agent:main:web:case:bench-${opts.label}-${runId}-${i}`;
    const chat = await runChatTurn(prompt, sessionKey);
    const tts = !opts.skipTts && chat.ok ? await runTts(chat.reply) : null;
    const rag = !opts.skipRag ? await runRagEmbed(prompt) : null;
    const e2eSerialMs = chat.ok && tts?.ok ? chat.totalMs + tts.totalMs : null;
    const ok = chat.ok && (opts.skipTts || Boolean(tts?.ok));
    if (!ok) errors++;
    records.push({
      run: i + 1,
      ok,
      chat: { ...chat, reply: undefined },
      tts,
      rag,
      e2eSerialMs,
    });
    console.error(
      `[${opts.label} #${i + 1}/${opts.runs}] ok=${ok} ttft=${chat.ttftMs}ms enDone=${chat.enDoneMs}ms chat=${chat.totalMs}ms (en=${chat.enChars}c zh=${chat.zhChars}c) tts=${tts?.totalMs ?? '-'}ms (audio=${tts?.audioDurationMs ?? '-'}ms) ragEmbed=${rag?.totalMs ?? '-'}ms e2e=${e2eSerialMs ?? '-'}ms`,
    );
  }

  const summary = {
    label: opts.label,
    timestamp: new Date().toISOString(),
    runs: opts.runs,
    errors,
    sessionMode: opts.sessionMode,
    chatTtftMs: stats(records.map((r) => r.chat.ttftMs)),
    chatEnDoneMs: stats(records.map((r) => r.chat.enDoneMs)),
    chatZhGenMs: stats(records.map((r) => r.chat.zhGenMs)),
    chatTotalMs: stats(records.map((r) => r.chat.totalMs)),
    enChars: stats(records.map((r) => r.chat.enChars)),
    ttsTotalMs: stats(records.map((r) => r.tts?.totalMs)),
    ttsAudioMs: stats(records.map((r) => r.tts?.audioDurationMs)),
    ragEmbedMs: stats(records.map((r) => r.rag?.totalMs)),
    e2eSerialMs: stats(records.map((r) => r.e2eSerialMs)),
    records,
  };

  const json = JSON.stringify(summary, null, 2);
  if (opts.out) await writeFile(opts.out, `${json}\n`, 'utf8');
  console.log(json);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
