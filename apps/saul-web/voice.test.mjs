// node --test apps/saul-web/voice.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createSaulWebServer, extractEnglishForTts, stripMarkdownForTts, SECURITY_HEADERS } from './server.mjs';

const KEY = 'nine-router-test-key-abcdef123456';
const up = { mode: 'ok', stt: [], tts: [] };
let mock;
let mockUrl;

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const close = (s) => new Promise((r) => s.close(() => r()));

before(async () => {
  mock = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (req.url === '/v1/audio/transcriptions') {
      up.stt.push({ headers: req.headers, body });
      if (up.mode === 'unauthorized') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: `bad key ${req.headers.authorization}` } }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ text: ' 房东扣我押金 ' }));
    }
    if (req.url === '/v1/audio/speech') {
      up.tts.push({ headers: req.headers, body: JSON.parse(body.toString('utf8')) });
      if (up.mode === 'fail') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: `tts-bridge down, key=${KEY}` } }));
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      return res.end(Buffer.from('ID3fakeaudio'));
    }
    res.writeHead(404);
    res.end();
  });
  mockUrl = `http://127.0.0.1:${await listen(mock)}`;
});

after(() => close(mock));

async function startApp(opts = {}) {
  const server = createSaulWebServer({ env: {}, envFile: null, nineRouterUrl: mockUrl, openclawUrl: 'http://127.0.0.1:1', ...opts });
  const port = await listen(server);
  return { base: `http://127.0.0.1:${port}`, stop: () => close(server) };
}

const wav = (n = 4096) => Buffer.alloc(n, 1);
const stt = (base, data, headers = {}) =>
  fetch(`${base}/api/voice/stt`, { method: 'POST', headers: { 'Content-Type': 'audio/wav', ...headers }, body: data });
const tts = (base, body, headers = {}) =>
  fetch(`${base}/api/voice/tts`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('security headers allow self microphone and blob media', () => {
  assert.equal(SECURITY_HEADERS['Permissions-Policy'], 'camera=(), microphone=(self), geolocation=(), payment=()');
  assert.match(SECURITY_HEADERS['Content-Security-Policy'], /media-src 'self' blob:/);
  assert.match(SECURITY_HEADERS['Content-Security-Policy'], /script-src 'self';/);
});

test('GET /api/voice/config reports state without leaking the key', async () => {
  let app = await startApp({ nineRouterKey: KEY });
  try {
    const res = await fetch(`${app.base}/api/voice/config`);
    const text = await res.text();
    assert.ok(!text.includes(KEY));
    assert.deepEqual(JSON.parse(text), { ok: true, voiceConfigured: true, asrModel: 'saul-asr', ttsModel: 'saul-tts', maxAudioBytes: 7 * 1024 * 1024, maxTextChars: 1200 });
  } finally {
    await app.stop();
  }
  app = await startApp({ env: { SAUL_9ROUTER_API_KEY: 'replace-via-init-saul', SAUL_ASR_MODEL_ALIAS: 'a1', SAUL_TTS_MODEL_ALIAS: 't1' } });
  try {
    const j = await (await fetch(`${app.base}/api/voice/config`)).json();
    assert.equal(j.voiceConfigured, false);
    assert.equal(j.asrModel, 'a1');
    assert.equal(j.ttsModel, 't1');
  } finally {
    await app.stop();
  }
});

test('POST /api/voice/stt forwards multipart audio with bearer key', async () => {
  up.mode = 'ok';
  const app = await startApp({ nineRouterKey: KEY });
  try {
    const audio = wav(2048);
    const res = await stt(app.base, audio);
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.ok, true);
    assert.equal(j.text, '房东扣我押金');
    assert.equal(typeof j.durationMs, 'number');
    const seen = up.stt.at(-1);
    assert.equal(seen.headers.authorization, `Bearer ${KEY}`);
    const boundary = seen.headers['content-type'].match(/boundary=(.+)$/)[1];
    const raw = seen.body.toString('latin1');
    assert.ok(raw.startsWith(`--${boundary}\r\n`));
    assert.match(raw, /name="model"\r\n\r\nsaul-asr\r\n/);
    assert.match(raw, /name="file"; filename="speech\.wav"\r\nContent-Type: audio\/wav\r\n\r\n/);
    assert.ok(raw.endsWith(`\r\n--${boundary}--\r\n`));
    assert.ok(seen.body.includes(audio), 'audio bytes forwarded verbatim');
  } finally {
    await app.stop();
  }
});

test('POST /api/voice/stt enforces type, size, origin and key', async () => {
  up.stt = [];
  let app = await startApp({ nineRouterKey: KEY });
  try {
    let res = await stt(app.base, wav(100));
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'audio_too_small');
    res = await stt(app.base, wav(7 * 1024 * 1024 + 1));
    assert.equal(res.status, 413);
    await res.text();
    res = await stt(app.base, wav(), { 'Content-Type': 'text/plain' });
    assert.equal(res.status, 415);
    await res.text();
    res = await stt(app.base, wav(), { Origin: 'https://evil.example' });
    assert.equal(res.status, 403);
    await res.text();
    assert.equal(up.stt.length, 0, 'nothing reached 9Router');
  } finally {
    await app.stop();
  }
  app = await startApp();
  try {
    const res = await stt(app.base, wav());
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'voice_not_configured');
  } finally {
    await app.stop();
  }
});

test('POST /api/voice/stt upstream 401 is redacted', async () => {
  up.mode = 'unauthorized';
  const app = await startApp({ nineRouterKey: KEY });
  try {
    const res = await stt(app.base, wav());
    assert.equal(res.status, 401);
    const text = await res.text();
    assert.ok(!text.includes(KEY));
    assert.equal(JSON.parse(text).error.code, 'voice_unauthorized');
  } finally {
    up.mode = 'ok';
    await app.stop();
  }
});

test('stripMarkdownForTts keeps spoken text only', () => {
  const out = stripMarkdownForTts('## 标题\n\n**重点** 和 _斜体_，见 [链接](https://x.y/z) https://evil.example/a\n\n```js\nconsole.log(1)\n```\n- 第一条\n> 引用 `code`');
  assert.ok(!/[#*_`>\[\]]/.test(out), out);
  assert.ok(!out.includes('http'));
  assert.ok(!out.includes('console.log'));
  for (const w of ['标题', '重点', '斜体', '链接', '第一条', '引用', 'code']) assert.ok(out.includes(w), w);
  assert.equal(stripMarkdownForTts('啊'.repeat(5000)).length, 1200);
});

test('POST /api/voice/tts extracts English-only speech from bilingual text and passes audio through', async () => {
  up.mode = 'ok';
  const app = await startApp({ nineRouterKey: KEY });
  try {
    const bilingual = '**English:**\n**S’all good**, man. ' + 'a '.repeat(800) + '\n\n**中文：**\n一切搞定，伙计！';
    const res = await tts(app.base, { text: bilingual, style: 'witty' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'audio/mpeg');
    assert.equal(res.headers.get('x-saul-tts-lang'), 'en');
    assert.equal(Buffer.from(await res.arrayBuffer()).toString(), 'ID3fakeaudio');
    const seen = up.tts.at(-1);
    assert.equal(seen.headers.authorization, `Bearer ${KEY}`);
    assert.equal(seen.body.model, 'saul-tts');
    assert.equal(seen.body.voice, 'saul-v1');
    assert.equal(seen.body.response_format, 'mp3');
    assert.equal(seen.body.style, 'witty');
    assert.ok(seen.body.input.length <= 1200 && seen.body.input.length > 0);
    assert.ok(seen.body.input.startsWith("S'all good, man."), seen.body.input);
    assert.equal(/[\u3400-\u9FFF]/u.test(seen.body.input), false, seen.body.input);
    assert.equal(seen.body.input.includes('English:'), false);

    // Pure bilingual extraction check (HTML tags + quotes inside Chinese block stay out)
    const extracted = extractEnglishForTts('**English:**\nDid you know that you have rights? (smiles)\n\n**中文：**\n你知道自己拥有权利吗？\n> "Better Call Saul!"\n<details><summary>拆局</summary></details>');
    assert.equal(extracted, 'Did you know that you have rights?');
    assert.equal(extractEnglishForTts('纯中文没有英文'), '');

    // Chinese-first layout with long 600+ char Chinese section + trailing 参考链接： / Sources: blocks
    const longChinese = '这是一段详细的中文分析说明，帮你先把情况理清楚。'.repeat(30);
    assert.ok(longChinese.length > 600);
    const zhFirstWithLinks = `**中文：**\n${longChinese}\n\n**English:**\nTake a breath and check the written lease before paying a dime. You still have real leverage here.\n\n参考链接：\n- Lease Guide https://example.com/lease-guide\n- Housing Portal https://example.com/portal`;
    const zhFirstExtracted = extractEnglishForTts(zhFirstWithLinks);
    assert.equal(zhFirstExtracted, 'Take a breath and check the written lease before paying a dime. You still have real leverage here.');
    assert.equal(/[\u3400-\u9FFF]/u.test(zhFirstExtracted), false);
    assert.equal(/https?:\/\//i.test(zhFirstExtracted), false);
    assert.equal(/Lease Guide|Housing Portal/i.test(zhFirstExtracted), false);

    // Very long Chinese section (>1200 chars) must NOT truncate the English section below it
    const veryLongZhFirst = `**中文：**\n${'中文分析内容。'.repeat(220)}\n\n**English:**\nClean English survives intact.\n\nSources:\n- Official Ref https://example.com/ref`;
    assert.equal(extractEnglishForTts(veryLongZhFirst), 'Clean English survives intact.');
  } finally {
    await app.stop();
  }
});

test('POST /api/voice/tts failures return text_fallback without key and reject Chinese-only text', async () => {
  up.mode = 'fail';
  let app = await startApp({ nineRouterKey: KEY });
  try {
    let res = await tts(app.base, { text: 'Better Call Saul!' });
    assert.equal(res.status, 502);
    const text = await res.text();
    assert.ok(!text.includes(KEY));
    const j = JSON.parse(text);
    assert.equal(j.ok, false);
    assert.equal(j.fallback, 'text_fallback');
    assert.equal(j.error.code, 'tts_failed');

    // Pure Chinese rejected before calling upstream
    res = await tts(app.base, { text: '你好，这是一段纯中文回复。' });
    assert.equal(res.status, 400);
    const cnErr = await res.json();
    assert.equal(cnErr.fallback, 'text_fallback');
    assert.equal(cnErr.error.code, 'no_english_text');

    res = await tts(app.base, { text: '```\nonly code\n```' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'empty_text');

    res = await tts(app.base, { text: 'hi there' }, { Origin: 'https://evil.example' });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).fallback, 'text_fallback');
  } finally {
    up.mode = 'ok';
    await app.stop();
  }
  app = await startApp();
  try {
    const j = await (await tts(app.base, { text: 'hi there' })).json();
    assert.equal(j.fallback, 'text_fallback');
    assert.equal(j.error.code, 'voice_not_configured');
  } finally {
    await app.stop();
  }
});
